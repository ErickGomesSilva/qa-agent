import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ensureAuthSessionFresh } from "./auth-session.ts";
import { config, resolveRequisitosPath } from "./config.ts";
import {
  countMassaCredentialMatches,
  mergeMultiCredentials,
  placeholderSenha,
  primaryCredentials,
  readMultiCredenciaisFromPath,
  resolveCredentialsMdPath,
} from "./credentials.ts";
import { loadMassaManifest } from "./massa/manifest.ts";
import { t } from "./i18n.ts";
import { runGenerateAgent } from "./generate-agent.ts";
import { runLogicAgent } from "./logic-agent.ts";
import { filterAccessesByEscopo, loadRunEscopo } from "./escopo.ts";
import { runLogicExplore } from "./logic-explore.ts";
import { ensureMapAndRoteiro } from "./roteiro-cache.ts";
import { runUserTour } from "./user-tour.ts";
import { runPlaywright } from "./playwright-runner.ts";
import { runK6, shouldRunK6 } from "./k6-runner.ts";
import { formatFatalSummaryTerminal, writeFatalSummary } from "./fatal-summary.ts";
import { emitResumeGuide } from "./resume-guide.ts";
import {
  clearContinuar,
  formatContinuarTerminal,
  loadContinuar,
  writeContinuarGuide,
} from "./pause-guide.ts";
import { activeRun, appendLog, getRun, saveRun } from "./store.ts";
import { runCoverageAudit } from "./coverage-audit.ts";
import { runDeepenAgent } from "./deepen-agent.ts";
import { runReqSync } from "./req-sync.ts";
import { runMassaUnblockBatch } from "./massa/runner.ts";
import { applyMassaBatch, mergePlaywrightEnvWithMassa } from "./massa/apply.ts";
import { prepareMassaForRun } from "./massa/generate.ts";
import { playwrightEnvFromResolved } from "./playwright-env.ts";
import { parsePlaywrightJsonFile } from "./playwright-parse.ts";
import { emitCoverageReportTerminal, writeCoverageReport } from "./coverage-report.ts";
import { displayReportInTerminal } from "./open-report.ts";
import type { CoverageAuditResult } from "./coverage-types.ts";
import { runTriageAgent } from "./triage-agent.ts";
import { join } from "node:path";
import { hasPendingGeneration, loadRoteiro } from "./generate-agent.ts";
import { verifyAndFixCase } from "./fix-loop.ts";
import { beginMission, checkGate, finishMission, hashInput, startPhase } from "./mission-state.ts";
import {
  budgetExceeded,
  budgetUsd,
  formatTotals,
  formatUsd,
  resetUsage,
  setUsagePhase,
  spentUsd,
  usageSnapshot,
  writeUsageReport,
} from "./llm/usage.ts";
import {
  loadProductFindings,
  mergeProductFindings,
  saveProductFindings,
} from "./product-findings.ts";
import { loadQuarantine, quarantineGrep, saveQuarantine, settleQuarantine } from "./quarantine.ts";
import { formatMatrixTerminal, writeTraceMatrix } from "./trace-matrix.ts";
import { buildProductBugInput, getConfiguredBugSink, syncProductFinding } from "./product-manager-runtime.ts";
import type {
  CreateRunBody,
  OrchestratorRun,
  PlaywrightFailure,
  ProductFinding,
  ResolvedCredentials,
  RunMode,
  StartRunOptions,
  StuckCase,
} from "./types.ts";
import {
  credenciaisPath,
  ensureChromium,
  ensureWorkspace,
  listSpecFiles,
  scriptsDir,
  syncRequisitos,
  workspaceDir,
} from "./workspace.ts";

function escapeGrep(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function failureKey(failure?: PlaywrightFailure): string {
  return (failure?.grepHint || failure?.title || "desconhecida").trim();
}

function invertFromItems(items: Array<{ grepHint?: string; us?: string }>): string | undefined {
  const parts = items
    .map((c) => c.grepHint || c.us)
    .filter((s): s is string => Boolean(s?.trim()))
    .map((s) => escapeGrep(s.trim()));
  const unique = [...new Set(parts)];
  return unique.length ? unique.join("|") : undefined;
}

function invertFromStuck(stuck: StuckCase[]): string | undefined {
  return invertFromItems(stuck);
}

function productFromFailure(failure: PlaywrightFailure | undefined, resumo: string): ProductFinding {
  const title = failure?.title ?? "desconhecida";
  const us = title.match(/US_[A-Z0-9_]+/)?.[0];
  const ca = title.match(/CA\d+/)?.[0];
  return {
    us,
    ca,
    title,
    grepHint: failure?.grepHint ?? us,
    resumo,
    classe: "PRODUTO",
  };
}

/**
 * Sincroniza um achado PRODUTO com o gestor de projetos configurado — SOMENTE quando o usuário
 * configurou explicitamente uma fonte MCP com escrita (requirementSourceKind="mcp"). Para a
 * imensa maioria das instalações (local/git, sem MCP) isto é um no-op silencioso: o comportamento
 * atual (webhook + PRODUTO.json local) permanece 100% inalterado.
 */
async function maybeSyncBugFinding(
  run: OrchestratorRun,
  item: ProductFinding,
  failure: PlaywrightFailure | undefined,
  log: (line: string) => void,
): Promise<void> {
  try {
    const sink = await getConfiguredBugSink(log);
    if (!sink) return;
    const input = buildProductBugInput({
      finding: item,
      failure,
      baseUrl: run.baseUrl,
      runId: run.id,
      reportRef: run.coverageMdPath,
    });
    const outcome = await syncProductFinding({ sink, input, e2eDir: run.e2eDir, onLog: log });
    if (outcome.status === "created" || outcome.status === "updated") {
      item.externalIssue = {
        provider: input.provider,
        id: outcome.issue.id,
        key: outcome.issue.key,
        url: outcome.issue.url,
      };
    }
  } catch (err) {
    log(
      `aviso: sincronização de Bug com o gestor falhou de forma inesperada — achado permanece local (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function stuckFromFailure(failure: PlaywrightFailure | undefined, attempts: number, limit: number): StuckCase {
  const title = failure?.title ?? "desconhecida";
  const us = title.match(/US_[A-Z0-9_]+/)?.[0];
  const ca = title.match(/CA\d+/)?.[0];
  return {
    us,
    ca,
    title,
    grepHint: failure?.grepHint ?? us,
    attempts,
    reason: `Limite de ${limit} retomadas TESTE — não finalizado; suíte seguiu`,
  };
}

const cancelled = new Set<string>();
const secrets = new Map<string, ResolvedCredentials>();

function credPrimary(creds: ResolvedCredentials) {
  return primaryCredentials(creds);
}

export function requestCancel(id: string): boolean {
  const run = getRun(id);
  if (!run) return false;
  cancelled.add(id);
  return true;
}

export function isCancelRequested(id: string): boolean {
  return cancelled.has(id);
}

type PauseReason = "usuario" | "orcamento";

class UserPauseError extends Error {
  constructor(
    message = "pausa solicitada pelo usuário",
    readonly reason: PauseReason = "usuario",
  ) {
    super(message);
    this.name = "UserPauseError";
  }
}

function throwIfCancelled(run: OrchestratorRun): void {
  if (cancelled.has(run.id)) throw new UserPauseError();
}

/** Fase atual (para o estado da missão e para o livro-caixa de custo). */
let currentPhaseId = "";

/**
 * Checkpoint: ponto seguro entre fases. Pausa se o usuário pediu (P/Esc) ou se o
 * orçamento (QA_BUDGET_USD) estourou; senão abre a próxima fase no ESTADO.json.
 */
function checkpoint(run: OrchestratorRun, phaseId: string): void {
  throwIfCancelled(run);
  if (budgetExceeded()) {
    throw new UserPauseError(
      `orçamento atingido: ${formatUsd(spentUsd())} de ${formatUsd(budgetUsd() ?? 0)} (QA_BUDGET_USD)`,
      "orcamento",
    );
  }
  currentPhaseId = phaseId;
  startPhase(phaseId);
  setUsagePhase(phaseId);
}

function isBudgetError(err: unknown): boolean {
  return (err as { name?: string } | undefined)?.name === "BudgetExceededError";
}

function finishUserPause(
  run: OrchestratorRun,
  log: (line: string) => void,
  reason: PauseReason = "usuario",
  detail?: string,
): void {
  cancelled.delete(run.id);
  run.status = "paused_user";
  run.error = reason === "orcamento" ? `Pausa por orçamento: ${detail ?? ""}` : "Pausa solicitada pelo usuário";
  if (reason === "orcamento") {
    log(`⏸ ${detail ?? "orçamento atingido"} — suba o orçamento na Missão (F8, Tab) ou em QA_BUDGET_USD e dê Enter para retomar do checkpoint`);
  }
  finishMission("pausada", { motivo: reason, fase: currentPhaseId, at: new Date().toISOString(), detalhe: detail });
  log("pausa: interrompendo no checkpoint — gravando CONTINUAR.md");
  try {
    const guide = writeContinuarGuide(run, "user_pause");
    run.continuarPath = guide.mdPath;
    for (const line of formatContinuarTerminal(guide)) log(line);
  } catch (err) {
    log(`aviso: nao gravou CONTINUAR.md (${err instanceof Error ? err.message : String(err)})`);
  }
  try {
    emitResumeGuide(run, log);
  } catch (err) {
    log(`aviso: nao gravou RETOMAR.md (${err instanceof Error ? err.message : String(err)})`);
  }
  saveRun(run);
}

function resolveRunCredentials(body: CreateRunBody): ResolvedCredentials {
  const defaultMd = credenciaisPath();
  const mdPath = body.credentialsMd
    ? resolveCredentialsMdPath(body.credentialsMd, scriptsDir())
    : existsSync(defaultMd)
      ? defaultMd
      : undefined;
  let fromMd: ReturnType<typeof readMultiCredenciaisFromPath> | undefined;
  if (mdPath && existsSync(mdPath)) {
    fromMd = readMultiCredenciaisFromPath(mdPath);
    if (fromMd.accesses[0] && placeholderSenha(fromMd.accesses[0])) {
      fromMd = {
        ...fromMd,
        accesses: fromMd.accesses.map((row, i) =>
          i === 0 ? { ...row, senha: undefined } : row,
        ),
      };
    }
  }

  const inlineAccess =
    body.login && body.senha
      ? [
          {
            authKind: body.authKind,
            login: body.login ?? body.email,
            senha: body.senha,
          },
        ]
      : undefined;

  return mergeMultiCredentials([
    fromMd,
    {
      baseUrl: body.baseUrl,
      accessCount: inlineAccess?.length,
      accesses: inlineAccess,
    },
  ]);
}

export async function startRun(
  body: CreateRunBody,
  opts: StartRunOptions = {},
): Promise<OrchestratorRun> {
  if (activeRun()) {
    throw Object.assign(new Error("Já existe uma rodada em andamento"), { status: 409 });
  }

  const requisitosPath = resolveRequisitosPath(body.requisitosPath);
  const { workspace, scripts } = ensureWorkspace();
  const creds = resolveRunCredentials(body);
  const grep = (body.grep ?? config.playwrightGrep).trim();
  const autoResumeOnTeste = body.autoResumeOnTeste ?? config.autoResumeOnTeste;
  const k6Enabled = body.k6Enabled ?? config.k6Enabled;
  const continueOnProduto = body.continueOnProduto ?? config.continueOnProduto;
  const retestQuarantine = body.retestQuarantine ?? config.retestQuarantine;
  const mode: RunMode = body.mode ?? "full";
  const continuar = mode === "full" ? loadContinuar() : undefined;
  const now = new Date().toISOString();
  const run: OrchestratorRun = {
    id: randomUUID(),
    status: "queued",
    createdAt: now,
    updatedAt: now,
    requisitosPath,
    baseUrl: creds.baseUrl,
    projectPath: workspace,
    e2eDir: scripts,
    grep,
    regenerate: Boolean(body.regenerate),
    autoResumeOnTeste,
    k6Enabled,
    continueOnProduto,
    retestQuarantine,
    mode,
    skipLogicAgent: Boolean(continuar?.resume.skipLogicAgent) && !body.regenerate,
    skipTour: Boolean(continuar?.resume.skipTour),
    stuckCases: [],
    productFindings: [],
    rounds: 0,
    log: [],
  };
  secrets.set(run.id, creds);
  saveRun(run);
  resetUsage();
  currentPhaseId = "";
  beginMission(run.id, mode, phasesForMode(mode));

  const done = loop(run, opts.onLog)
    .then(() => {
      const paused = /^(paused_|aguardando)/.test(run.status);
      if (run.status === "error") finishMission("falhou");
      else if (!paused) finishMission("concluida");
    })
    .catch((err) => {
      const log = bindLog(run, opts.onLog);
      if (err instanceof UserPauseError) {
        finishUserPause(run, log, err.reason, err.reason === "orcamento" ? err.message : undefined);
        return;
      }
      if (isBudgetError(err)) {
        finishUserPause(run, log, "orcamento", err instanceof Error ? err.message : String(err));
        return;
      }
      if (cancelled.has(run.id)) {
        finishUserPause(run, log);
        return;
      }
      finishMission("falhou");
      recordFatal(run, log, err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      const log = bindLog(run, opts.onLog);
      try {
        const snap = usageSnapshot();
        if (snap.total.calls || snap.total.unmetered) {
          writeUsageReport(join(scriptsDir(), "falhas", "CUSTO.json"));
          log(`custo LLM estimado da rodada: ${formatTotals(snap.total)} — detalhe em scripts/falhas/CUSTO.md`);
        }
      } catch (e) {
        log(`aviso: nao gravou CUSTO.json (${e instanceof Error ? e.message : String(e)})`);
      }
      secrets.delete(run.id);
      cancelled.delete(run.id);
    });

  if (opts.wait) {
    await done;
    return getRun(run.id) ?? run;
  }
  return run;
}

/** Fases que cada etapa realmente percorre (as outras nem aparecem na tela). */
function phasesForMode(mode: RunMode): string[] {
  switch (mode) {
    case "map-roteiro":
      return ["requisitos", "mapa"];
    case "scripts":
      return ["requisitos", "mapa", "geracao"];
    case "tests-only":
      return ["requisitos", "auditoria", "massa", "playwright", "relatorios"];
    case "full":
      return [
        "requisitos",
        "mapa",
        "geracao",
        "logica",
        ...(config.tourEnabled ? ["jornada"] : []),
        "auditoria",
        "massa",
        "playwright",
        "relatorios",
      ];
    default:
      return ["requisitos"];
  }
}

function bindLog(
  run: OrchestratorRun,
  onLog?: (line: string) => void,
): (line: string) => void {
  return (line: string) => {
    appendLog(run, line);
    onLog?.(line);
  };
}

function recordFatal(run: OrchestratorRun, log: (line: string) => void, errMsg: string): void {
  run.status = "error";
  run.error = errMsg;
  log(`erro fatal: ${run.error}`);
  try {
    const summary = writeFatalSummary(run);
    run.fatalSummaryPath = summary.mdPath;
    for (const line of formatFatalSummaryTerminal(summary)) log(line);
  } catch (summaryErr) {
    log(
      `aviso: nao foi possivel gravar FALHA-FATAL.md (${summaryErr instanceof Error ? summaryErr.message : String(summaryErr)})`,
    );
  }
  try {
    emitResumeGuide(run, log);
  } catch (err) {
    log(`aviso: nao gravou RETOMAR.md (${err instanceof Error ? err.message : String(err)})`);
  }
  saveRun(run);
}

async function runCoverageAuditPhase(
  run: OrchestratorRun,
  log: (line: string) => void,
): Promise<CoverageAuditResult> {
  run.status = "auditing_coverage";
  saveRun(run);
  log("auditoria de cobertura: classificando specs (@executavel vs @rascunho / massa / sem-ui)");
  try {
    return runCoverageAudit({
      onLog: log,
      autoDowngrade: config.autoDowngradeStubs,
      strict: config.strictCoverage,
    });
  } catch (err) {
    run.status = "error";
    run.error = err instanceof Error ? err.message : String(err);
    saveRun(run);
    throw err;
  }
}

async function finalizeCoverageReport(
  run: OrchestratorRun,
  audit: CoverageAuditResult,
  log: (line: string) => void,
  playwright?: import("./types.ts").PlaywrightOutcome,
): Promise<void> {
  const hadPlaywright = !!playwright;
  const report = writeCoverageReport({
    audit,
    playwright,
    requisitosPath: run.requisitosPath,
    triage: run.triage
      ? {
          classe: run.triage.classe,
          us: run.triage.us,
          ca: run.triage.ca,
          resumo: run.triage.resumo,
        }
      : undefined,
    stuckCases: run.stuckCases,
    productFindings: run.productFindings,
  });
  run.coverage = report.summary;
  run.coverageMdPath = report.mdPath;
  const matrix = writeTraceMatrix({
    requisitosPath: run.requisitosPath,
    playwrightJsonPath: playwright?.rawJsonPath,
    stuck: run.stuckCases,
    products: run.productFindings,
  });
  run.matrixMdPath = matrix.mdPath;
  emitCoverageReportTerminal(report, log);
  for (const line of formatMatrixTerminal(matrix.matrix, 12)) log(line);
  if (hadPlaywright) {
    displayReportInTerminal(report.mdPath, log);
  }
  saveRun(run);
}

async function tryRunK6Phase(
  run: OrchestratorRun,
  log: (line: string) => void,
): Promise<boolean> {
  if (!shouldRunK6({ mode: run.mode, enabled: run.k6Enabled })) return true;

  run.status = "running_k6";
  saveRun(run);
  try {
    run.k6 = await runK6({
      runId: run.id,
      baseUrl: run.baseUrl,
      requisitosPath: run.requisitosPath,
      onLog: log,
    });
    saveRun(run);
    if (run.k6.reportMdPath) displayReportInTerminal(run.k6.reportMdPath, log);
    if (!run.k6.passed) {
      log(
        config.k6Strict || run.mode === "load-only"
          ? "k6: thresholds falharam — rodada marcada como load_failed"
          : "k6: aviso — thresholds falharam (Playwright ok; defina K6_STRICT=true para falhar a rodada)",
      );
      if (run.mode === "load-only") return false;
      return !config.k6Strict;
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`k6: ${msg}`);
    if (run.mode === "load-only" || config.k6Strict) return false;
    return true;
  }
}

/**
 * Ponto de aprovação (QA_APROVAR=roteiro,specs). Para a rodada pedindo revisão;
 * o próximo Enter com o mesmo conteúdo conta como aprovado. Devolve true se parou.
 */
function awaitApproval(
  run: OrchestratorRun,
  log: (line: string) => void,
  gate: string,
  hash: string,
  lines: string[],
): boolean {
  if (checkGate(gate, hash) === "seguir") return false;
  run.status = "aguardando_aprovacao";
  for (const l of lines) log(`⏸ ${l}`);
  finishMission("pausada", { motivo: "aprovacao", fase: gate, at: new Date().toISOString() });
  saveRun(run);
  try {
    emitResumeGuide(run, log);
  } catch {
    /* guia é opcional aqui */
  }
  return true;
}

async function loop(run: OrchestratorRun, onLog?: (line: string) => void): Promise<void> {
  const log = bindLog(run, onLog);
  const creds = secrets.get(run.id);
  if (!creds) throw new Error("credenciais da rodada ausentes na memória");

  const continuar = loadContinuar();
  if (continuar && run.mode === "full") {
    log(`▸ retomada — lendo CONTINUAR.md (${continuar.at})`);
    log(continuar.resume.note);
  }

  log(`sincronizando requisitos → ${workspaceDir()}/requisitos`);
  checkpoint(run, "requisitos");
  log("▸ fase: Preparacao — sincronizando requisitos");
  syncRequisitos(run.requisitosPath);
  runReqSync(log);
  throwIfCancelled(run);

  if (run.mode === "load-only") {
    log("modo load-only — smoke/carga k6 (Playwright não executado)");
    const k6ok = await tryRunK6Phase(run, log);
    run.status = k6ok ? "load_complete" : "load_failed";
    saveRun(run);
    return;
  }

  if (run.mode === "audit-only") {
    const audit = await runCoverageAuditPhase(run, log);
    await finalizeCoverageReport(run, audit, log);
    run.status = "audit_complete";
    log("modo audit-only — Playwright não executado");
    saveRun(run);
    return;
  }

  if (run.mode === "deepen-stubs") {
    await ensureChromium(log);
    run.status = "exploring_logic";
    saveRun(run);
    await runLogicExplore({
      baseUrl: creds.baseUrl,
      authKind: credPrimary(creds).authKind,
      login: credPrimary(creds).login,
      senha: credPrimary(creds).senha,
      onLog: log,
    });
    let audit = await runCoverageAuditPhase(run, log);
    run.status = "deepening_stubs";
    saveRun(run);
    await runDeepenAgent({
      baseUrl: creds.baseUrl,
      cases: audit.findings,
      limit: config.deepenLimit,
      onLog: log,
    });
    audit = runCoverageAudit({
      onLog: log,
      autoDowngrade: config.autoDowngradeStubs,
      strict: config.strictCoverage,
    });
    await finalizeCoverageReport(run, audit, log);
    run.status = "deepen_complete";
    log("modo deepen-stubs concluido");
    saveRun(run);
    return;
  }

  if (run.mode === "unblock-massa") {
    await ensureChromium(log);
    ensureAuthSessionFresh({
      baseUrl: creds.baseUrl,
      authKind: credPrimary(creds).authKind,
      login: credPrimary(creds).login,
      senha: credPrimary(creds).senha,
      accesses: creds.accesses,
      onLog: log,
    });
    let audit = await runCoverageAuditPhase(run, log);
    log("▸ fase: Massa — sincronizando dados e aplicando setups");
    await prepareMassaForRun({
      creds,
      generateLimit: config.massaGenerateLimit,
      onLog: log,
    });
    await applyMassaBatch({ creds, limit: config.massaApplyLimit, onLog: log });
    run.status = "unblocking_massa";
    saveRun(run);
    await runMassaUnblockBatch({
      creds,
      runId: run.id,
      limit: config.massaUnblockLimit,
      onLog: log,
    });
    audit = runCoverageAudit({
      onLog: log,
      autoDowngrade: config.autoDowngradeStubs,
      strict: config.strictCoverage,
    });
    await finalizeCoverageReport(run, audit, log);
    run.status = "unblock_complete";
    log("modo unblock-massa concluido");
    saveRun(run);
    return;
  }

  if (run.mode === "generate-massa") {
    let audit = await runCoverageAuditPhase(run, log);
    run.status = "generating_massa";
    saveRun(run);
    log("▸ fase: Massa — gerando scripts/massa/dados.json (runtime)");
    const prep = await prepareMassaForRun({
      creds,
      generateLimit: config.massaGenerateLimit,
      onLog: log,
    });
    log(`massa generate concluido: ${prep.entries} entrada(s), ${prep.generated} preenchida(s) pelo agente`);
    audit = runCoverageAudit({
      onLog: log,
      autoDowngrade: config.autoDowngradeStubs,
      strict: config.strictCoverage,
    });
    await finalizeCoverageReport(run, audit, log);
    run.status = "massa_complete";
    saveRun(run);
    return;
  }

  if (run.mode === "user-tour") {
    await ensureChromium(log);
    run.status = "touring";
    saveRun(run);
    const tour = await runUserTour({
      baseUrl: creds.baseUrl,
      authKind: credPrimary(creds).authKind,
      login: credPrimary(creds).login,
      senha: credPrimary(creds).senha,
      headed: true,
      onLog: log,
    });
    log(`jornada gravada: ${tour.mdPath}`);
    run.status = "tour_complete";
    saveRun(run);
    return;
  }

  await ensureChromium(log);
  throwIfCancelled(run);

  const testsOnly = run.mode === "tests-only";
  const mapOnly = run.mode === "map-roteiro";
  const scriptsOnly = run.mode === "scripts";

  let explore: import("./logic-explore.ts").ExploreResult | undefined;

  if (testsOnly) {
    if (listSpecFiles().length === 0) {
      run.status = "error";
      run.error = "Etapa testes: nenhum spec em scripts/tests. Na F7 escolha Scripts, grave e rode na F8.";
      log(run.error);
      saveRun(run);
      return;
    }
    if (run.regenerate) log("R ignorado na etapa testes — não refaz mapa nem specs");
    log("etapa testes — pulando mapa, roteiro, geração de specs e agente de lógica");
  } else {
  checkpoint(run, "mapa");
  run.status = "exploring_logic";
  saveRun(run);
  log("▸ fase: Mapa por perfil — Playwright (menu, controles, HTTP 4xx) antes de gerar specs");
  const escopo = loadRunEscopo();
  const mapAccesses = filterAccessesByEscopo(creds.accesses, escopo);
  const mapped = await ensureMapAndRoteiro({
    baseUrl: creds.baseUrl,
    accesses: mapAccesses,
    allAccessesForLabels: creds.accesses,
    escopo,
    force: run.regenerate && !scriptsOnly,
    onLog: log,
  });
  explore = mapped.explore;
  if (mapped.mapReused && mapped.roteiroReused) {
    log("▸ fase: Mapa/roteiro — reutilizados (sem novo crawl)");
  } else if (mapped.mapReused) {
    log("▸ fase: Mapa reutilizado — roteiro atualizado");
  }
  throwIfCancelled(run);

  if (mapOnly) {
    run.status = "map_complete";
    log("etapa mapa+roteiro concluída. Specs e Playwright não rodaram.");
    log("próximo: F7 etapa Scripts, depois F8 Enter, para gerar os testes sem refazer o crawl.");
    saveRun(run);
    return;
  }

  const roteiroAtual = loadRoteiro();
  if (
    roteiroAtual &&
    awaitApproval(run, log, "roteiro", hashInput(roteiroAtual.linhas), [
      `aprovação: revise scripts/falhas/ROTEIRO.json (${roteiroAtual.linhas.length} linha(s)) antes de gerar specs.`,
      'Enter na Missão de novo = aprovado; a geração começa. Para desligar, tire "roteiro" de QA_APROVAR.',
    ])
  ) {
    return;
  }

  checkpoint(run, "geracao");
  const specsBefore = listSpecFiles();
  const pendingGen = specsBefore.length > 0 && !run.regenerate && hasPendingGeneration();
  if (specsBefore.length === 0 || run.regenerate || pendingGen) {
    run.status = "generating_scripts";
    saveRun(run);
    log(
      specsBefore.length === 0
        ? "sem scripts — disparando agente para escrever Playwright a partir do roteiro + requisitos"
        : run.regenerate
          ? "regenerate=true — agente vai reescrever os scripts"
          : "retomando geração: há US sem spec ou com geração interrompida",
    );
    log("▸ fase: Gerando specs — agente IA (ROTEIRO.json + MAPA-PERFIL + requisitos)");
    await runGenerateAgent({
      requisitosPath: run.requisitosPath,
      baseUrl: run.baseUrl,
      authKind: credPrimary(creds).authKind,
      regenerate: run.regenerate,
      onLog: log,
    });
    log(t("notice.scriptsCreated", { n: listSpecFiles().length }));
  } else {
    log(t("notice.scriptsFound", { n: specsBefore.length }));
  }
  throwIfCancelled(run);

  if (scriptsOnly) {
    run.status = "scripts_complete";
    log("etapa scripts concluída. Agente de lógica, jornada e Playwright não rodaram.");
    log("próximo: F7 etapa Testes, depois F8 Enter, para executar os specs sem refazer mapa nem geração.");
    saveRun(run);
    return;
  }

  if (
    awaitApproval(run, log, "specs", hashInput(listSpecFiles().map((f) => f.replace(/\\/g, "/")).sort()), [
      "aprovação: revise os specs em scripts/tests e o relatório de cobertura antes de rodar o Playwright.",
      'Enter na Missão de novo = aprovado. Para desligar, tire "specs" de QA_APROVAR.',
    ])
  ) {
    return;
  }

  checkpoint(run, "logica");
  if (run.skipLogicAgent) {
    log("retomada: pulando agente de lógica / RNs (CONTINUAR.md)");
  } else if (!explore) {
    log("agente de lógica pulado — mapa não produzido nesta etapa");
  } else {
    await runLogicAgent({
      baseUrl: creds.baseUrl,
      explore,
      onLog: log,
    });
  }
  throwIfCancelled(run);

  if (config.tourEnabled) checkpoint(run, "jornada");
  if (config.tourEnabled && !run.skipTour) {
    run.status = "touring";
    saveRun(run);
    const tour = await runUserTour({
      baseUrl: creds.baseUrl,
      authKind: credPrimary(creds).authKind,
      login: credPrimary(creds).login,
      senha: credPrimary(creds).senha,
      onLog: log,
    });
    log(`jornada gravada: ${tour.mdPath}`);
  } else if (config.tourEnabled && run.skipTour) {
    log("retomada: pulando jornada (CONTINUAR.md)");
  }
  throwIfCancelled(run);
  }

  checkpoint(run, "auditoria");
  log("▸ fase: Auditoria — classificando cobertura dos CAs");
  const audit = await runCoverageAuditPhase(run, log);
  await finalizeCoverageReport(run, audit, log);
  throwIfCancelled(run);

  try {
    const manifest = loadMassaManifest();
    const matched = countMassaCredentialMatches(manifest.entries, creds.accesses);
    if (manifest.entries.length) {
      log(
        `credenciais: ${creds.accessCount} acesso(s); ${matched}/${manifest.entries.length} CAs de massa com perfil correspondente`,
      );
    } else if (creds.accessCount > 1) {
      log(`credenciais: ${creds.accessCount} acesso(s) configurados`);
    }
  } catch {
    if (creds.accessCount > 1) log(`credenciais: ${creds.accessCount} acesso(s) configurados`);
  }

  checkpoint(run, "massa");
  if (config.massaGenerateEnabled) {
    log("▸ fase: Massa — sincronizando dados de teste (dados.json / dados.md)");
    await prepareMassaForRun({
      creds,
      generateLimit: config.massaGenerateLimit,
      onLog: log,
    });
    await applyMassaBatch({ creds, limit: config.massaApplyLimit, onLog: log });
  }
  throwIfCancelled(run);

  ensureAuthSessionFresh({
    baseUrl: creds.baseUrl,
    authKind: credPrimary(creds).authKind,
    login: credPrimary(creds).login,
    senha: credPrimary(creds).senha,
    accesses: creds.accesses,
    onLog: log,
  });

  checkpoint(run, "playwright");
  const resumeLimit = config.testeResumeLimit;
  const maxLoops = 80;
  const stuck: StuckCase[] = [];
  const products: ProductFinding[] = run.productFindings ?? [];
  const storedQuarantine = loadQuarantine().cases;
  const retest = Boolean(run.retestQuarantine);
  if (retest && storedQuarantine.length) {
    const qg = quarantineGrep(storedQuarantine);
    if (qg) {
      run.grep = qg;
      log(`reteste de quarentena: ${storedQuarantine.length} caso(s) — grep=${qg}`);
    }
  } else if (storedQuarantine.length) {
    log(`quarentena ativa: ${storedQuarantine.length} caso(s) excluídos desta rodada (F7 retestar para incluir)`);
  }
  let sameKey = "";
  let sameAttempts = 0;

  const persistArtifacts = (pw?: import("./types.ts").PlaywrightOutcome) => {
    run.stuckCases = stuck;
    run.productFindings = products;
    const passedRows =
      pw?.rawJsonPath && existsSync(pw.rawJsonPath)
        ? parsePlaywrightJsonFile(pw.rawJsonPath).filter((r) => r.status === "passed")
        : [];
    const nextQ = settleQuarantine({
      previous: storedQuarantine,
      newStuck: stuck,
      passedRows,
      retest,
    });
    saveQuarantine(nextQ);
    saveProductFindings(mergeProductFindings(loadProductFindings(), products));
  };

  const endSuite = async (
    pw: import("./types.ts").PlaywrightOutcome | undefined,
    kind: "ok" | "empty",
  ) => {
    persistArtifacts(pw);
    if (products.length) {
      run.status = "complete_with_findings";
      log(`PRODUTO (${products.length}): suíte seguiu; veja F9 Matriz / PRODUTO.json`);
      for (const p of products) {
        const id = [p.us, p.ca].filter(Boolean).join(" ") || p.title.slice(0, 80);
        log(`PRODUTO ▸ ${id} — ${p.resumo}`);
      }
    } else {
      run.status = "passed";
    }
    startPhase("relatorios");
    setUsagePhase("relatorios");
    if (kind === "empty") log("sem testes restantes no recorte — encerrando");
    if (stuck.length) {
      log(`NÃO FINALIZADO (${stuck.length}): casos que esgotaram ${resumeLimit} retomadas TESTE`);
      for (const c of stuck) {
        const id = [c.us, c.ca].filter(Boolean).join(" ") || c.title.slice(0, 80);
        log(`NÃO FINALIZADO ★ ${id} — ${c.reason}`);
      }
    }
    await finalizeCoverageReport(run, audit, log, pw);
    if (pw?.passed || products.length || stuck.length) {
      const k6ok = await tryRunK6Phase(run, log);
      if (!k6ok) run.status = "load_failed";
    }
    clearContinuar();
    if (continuar) log("CONTINUAR.md removido — retomada concluída");
    try {
      emitResumeGuide(run, log);
    } catch (err) {
      log(`aviso: nao gravou RETOMAR.md (${err instanceof Error ? err.message : String(err)})`);
    }
    saveRun(run);
  };

  while (run.rounds < maxLoops) {
    if (cancelled.has(run.id)) {
      finishUserPause(run, log);
      return;
    }

    run.rounds += 1;
    run.status = run.rounds === 1 ? "running_playwright" : "resuming";
    const invert = invertFromItems([
      ...(retest ? [] : storedQuarantine),
      ...stuck,
      ...products,
    ]);
    const grep = run.grep;
    log(
      `Playwright rodada ${run.rounds} url=${run.baseUrl} grep=${grep || "(todos)"} invert=${invert ?? "(nenhum)"} max-failures=1 k6=${run.k6Enabled ? "sim" : "nao"} seguirProduto=${run.continueOnProduto ? "sim" : "nao"}`,
    );
    saveRun(run);

    const pw = await runPlaywright({
      e2eDir: run.e2eDir,
      grep,
      grepInvert: invert,
      runId: run.id,
      env: mergePlaywrightEnvWithMassa(creds),
      onLog: log,
      shouldAbort: () => cancelled.has(run.id),
    });
    if (cancelled.has(run.id)) {
      finishUserPause(run, log);
      return;
    }
    run.playwright = pw;
    saveRun(run);

    if (pw.passed) {
      const s = pw.stats;
      log(
        `Playwright concluido: ${s.expected} ok | ${s.unexpected} falha(s) | ${s.skipped} pulado(s) | rodada ${run.rounds}`,
      );
      await endSuite(pw, "ok");
      return;
    }

    const noTests =
      pw.failures[0]?.title === "Nenhum teste executado" ||
      (pw.stats.expected === 0 && pw.stats.unexpected === 0);
    if (noTests && (stuck.length || products.length || storedQuarantine.length)) {
      await endSuite(pw, "empty");
      return;
    }

    const failure = pw.failures[0];
    log(`suíte parada na falha: ${failure?.title ?? "desconhecida"}`);
    run.status = "paused_triage";
    saveRun(run);

    run.status = "running_agent";
    log("disparando agente (triagem; Playwright permanece o oraculo)");
    log("▸ fase: Triagem IA — classificando falha");
    saveRun(run);

    const triage = await runTriageAgent({
      projectPath: run.projectPath,
      e2eDir: run.e2eDir,
      grep: failure?.grepHint ?? run.grep,
      playwright: pw,
      onLog: log,
    });
    throwIfCancelled(run);
    run.triage = triage;
    log(
      `triagem classe=${triage.classe} corrigiuTeste=${triage.corrigiuTeste} discord=${triage.discordEnviado}`,
    );
    if (triage.classe === "AMBIENTE") {
      log("⚠ AMBIENTE — isto NÃO é bug de produto. Suíte PARADA para você corrigir infra/ferramenta.");
      log(`⚠ ${triage.resumo}`);
      log("⚠ Detalhe: scripts/falhas/AVISO-AMBIENTE.md (e TRIAGEM.json)");
    } else if (triage.classe === "MASSA") {
      log("⚠ MASSA — suíte parada; falta dado/credencial de teste (não é PRODUTO).");
    } else if (triage.classe === "INCONCLUSIVO") {
      log("⚠ INCONCLUSIVO — suíte parada; evidência insuficiente para classificar.");
    }
    saveRun(run);

    if (triage.classe === "TESTE" && run.autoResumeOnTeste && failure?.grepHint) {
      // Corretor de trecho: valida só este caso; se ainda falhar, um sub-agente corrige o test().
      const grepCaso = failure.grepHint;
      const fix = await verifyAndFixCase({
        failure,
        e2eDir: run.e2eDir,
        limit: resumeLimit,
        onLog: log,
        shouldAbort: () => cancelled.has(run.id),
        runCase: (subdir) =>
          runPlaywright({
            e2eDir: run.e2eDir,
            grep: grepCaso,
            runId: run.id,
            subdir: `r${run.rounds}-${subdir}`,
            env: mergePlaywrightEnvWithMassa(creds),
            onLog: log,
            shouldAbort: () => cancelled.has(run.id),
          }),
      });
      throwIfCancelled(run);
      const key = failureKey(failure);
      if (key === sameKey) sameAttempts += 1;
      else {
        sameKey = key;
        sameAttempts = 1;
      }
      if (fix.kind === "passou" && sameAttempts < resumeLimit) {
        log(`TESTE corrigido e validado isoladamente (${fix.tentativas} reexecução(ões)) — retomando suíte`);
        continue;
      }
      if (fix.kind === "regra") {
        log(`⚠ ${fix.classe} na reexecução do caso — ${fix.motivo}`);
        run.status = fix.classe === "AMBIENTE" ? "paused_ambiente" : "paused_massa";
        persistArtifacts(pw);
        await finalizeCoverageReport(run, audit, log, pw);
        try {
          emitResumeGuide(run, log);
        } catch (err) {
          log(`aviso: nao gravou RETOMAR.md (${err instanceof Error ? err.message : String(err)})`);
        }
        return;
      }
      const item = stuckFromFailure(failure, fix.tentativas, resumeLimit);
      if (fix.kind === "possivel-produto") item.reason = `Corretor suspeita de PRODUTO — revisar: ${fix.motivo}`;
      else if (fix.kind === "falhou") item.reason = `Corretor não estabilizou: ${fix.motivo}`;
      else item.reason = `Passa isolado mas volta a falhar na suíte (instável) — ${sameAttempts} vez(es)`;
      stuck.push(item);
      run.stuckCases = stuck;
      const sid = [item.us, item.ca].filter(Boolean).join(" ") || item.title.slice(0, 80);
      log(`NÃO FINALIZADO ★ ${sid} — ${item.reason}`);
      log("seguindo para a próxima US (grep-invert atualizado)");
      sameKey = "";
      sameAttempts = 0;
      continue;
    }

    if (triage.classe === "TESTE" && triage.corrigiuTeste && run.autoResumeOnTeste) {
      const key = failureKey(failure);
      if (key === sameKey) sameAttempts += 1;
      else {
        sameKey = key;
        sameAttempts = 1;
      }

      if (sameAttempts >= resumeLimit) {
        const item = stuckFromFailure(failure, sameAttempts, resumeLimit);
        stuck.push(item);
        run.stuckCases = stuck;
        const id = [item.us, item.ca].filter(Boolean).join(" ") || item.title.slice(0, 80);
        log(`NÃO FINALIZADO ★ ${id} — ${item.reason}`);
        log(`seguindo para a próxima US (grep-invert atualizado)`);
        sameKey = "";
        sameAttempts = 0;
        continue;
      }

      log(
        `TESTE corrigido — retomando suíte (tentativa ${sameAttempts}/${resumeLimit} neste caso; Playwright continua sendo o runner)`,
      );
      continue;
    }

    if (triage.classe === "PRODUTO" && run.continueOnProduto) {
      const item = productFromFailure(failure, triage.resumo);
      products.push(item);
      run.productFindings = products;
      const id = [item.us, item.ca].filter(Boolean).join(" ") || item.title.slice(0, 80);
      log(`PRODUTO ▸ ${id} — gravado; suíte segue (F9 Matriz)`);
      await maybeSyncBugFinding(run, item, failure, log);
      sameKey = "";
      sameAttempts = 0;
      continue;
    }

    if (triage.classe === "PRODUTO") {
      run.status = "paused_produto";
      await maybeSyncBugFinding(run, productFromFailure(failure, triage.resumo), failure, log);
    }
    else if (triage.classe === "MASSA") run.status = "paused_massa";
    else if (triage.classe === "AMBIENTE") run.status = "paused_ambiente";
    else if (triage.classe === "TESTE") run.status = "paused_triage";
    else run.status = "paused_inconclusivo";

    persistArtifacts(pw);
    log(`suíte permanece parada (status=${run.status})`);
    await finalizeCoverageReport(run, audit, log, pw);
    try {
      emitResumeGuide(run, log);
    } catch (err) {
      log(`aviso: nao gravou RETOMAR.md (${err instanceof Error ? err.message : String(err)})`);
    }
    return;
  }

  persistArtifacts(run.playwright);
  recordFatal(run, log, `Limite interno de ${maxLoops} voltas da suíte`);
}
