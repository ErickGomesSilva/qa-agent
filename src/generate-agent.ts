import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadQaSkill } from "./llm/skill.ts";
import { runCoverageAudit } from "./coverage-audit.ts";
import { writeCoverageReport } from "./coverage-report.ts";
import { loadCoverageFile, normalizeCase, saveCoverageFile } from "./coverage-migrate.ts";
import type { CoverageCase } from "./coverage-types.ts";
import { runLlmAgent } from "./llm/run.ts";
import { buildGeneratePrompt } from "./prompt-generate.ts";
import { listRequirementCases, type CaRecord } from "./req-sync.ts";
import type { RoteiroFile, RoteiroLinha } from "./roteiro.ts";
import { clearRegenerate, hashInput, markRegenerate, missionState, unitIsDone } from "./mission-state.ts";
import { delegarTool, makeDelegationHandler, runPool, runSubagent, subagentConcurrency } from "./subagents.ts";
import { listSpecFiles, requisitosDestDir, scriptsDir, workspaceDir } from "./workspace.ts";
import type { AuthKind } from "./types.ts";

export type GenerationPlan = {
  /** US a gerar nesta rodada. */
  pending: string[];
  /** US puladas (spec já existe / unidade concluída). */
  skipped: string[];
  /** Linhas do roteiro por US. */
  byUs: Map<string, RoteiroLinha[]>;
};

export function loadRoteiro(): RoteiroFile | undefined {
  const path = join(scriptsDir(), "falhas", "ROTEIRO.json");
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as RoteiroFile;
    return Array.isArray(raw.linhas) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function specPathForUs(us: string): string {
  return join(scriptsDir(), "tests", `${us}.spec.ts`);
}

export function generationUnitId(us: string): string {
  return `gerador:${us}`;
}

export function generationInputHash(us: string, linhas: RoteiroLinha[], cas: CaRecord[]): string {
  return hashInput({ us, linhas, cas: cas.map((c) => ({ ca: c.ca, hash: c.hash })) });
}

/**
 * Decide quais US gerar. Regras:
 * - Refazer: todas, menos as que já foram refeitas depois do pedido de Refazer (retomada).
 * - Normal: só US sem spec, ou cuja unidade ficou incompleta numa rodada anterior.
 */
export function planGeneration(opts: {
  roteiro: RoteiroFile;
  cases: CaRecord[];
  regenerate: boolean;
  specExists?: (us: string) => boolean;
}): GenerationPlan {
  const byUs = new Map<string, RoteiroLinha[]>();
  for (const l of opts.roteiro.linhas) {
    const list = byUs.get(l.us) ?? [];
    list.push(l);
    byUs.set(l.us, list);
  }
  const specExists = opts.specExists ?? ((us: string) => existsSync(specPathForUs(us)));
  const pending: string[] = [];
  const skipped: string[] = [];
  for (const [us, linhas] of byUs) {
    const hash = generationInputHash(us, linhas, opts.cases.filter((c) => c.us === us));
    const done = unitIsDone(generationUnitId(us), hash);
    const unit = missionState()?.units[generationUnitId(us)];
    const incomplete = unit && unit.status !== "concluida";
    if (opts.regenerate ? !done : !specExists(us) || incomplete) pending.push(us);
    else skipped.push(us);
  }
  return { pending, skipped, byUs };
}

/** Há US do roteiro sem spec ou com geração interrompida? (usado para retomar sem "Refazer"). */
export function hasPendingGeneration(): boolean {
  const roteiro = loadRoteiro();
  if (!roteiro?.linhas.length) return false;
  const plan = planGeneration({ roteiro, cases: listRequirementCases(requisitosDestDir()), regenerate: false });
  return plan.pending.length > 0;
}

function briefingForUs(opts: {
  us: string;
  linhas: RoteiroLinha[];
  cases: CaRecord[];
  baseUrl: string;
  authKind: AuthKind;
  regenerate: boolean;
}): string {
  const cas = opts.cases
    .filter((c) => c.us === opts.us)
    .map((c) => `### ${c.ca} (${c.arquivo})\n${c.bloco.trim().slice(0, 1500)}`)
    .join("\n\n");
  const paths = [...new Set(opts.linhas.map((l) => l.onde).filter(Boolean))];
  return `# Gerar specs de ${opts.us}

BASE_URL: ${opts.baseUrl}
Autenticação: ${opts.authKind === "cpf" ? "CPF + senha" : "e-mail + senha"} via e2eEnv() / loginAs(). Nunca hardcode.
${opts.regenerate ? "Modo REFAZER: reescreva o spec desta US do zero." : "Complete os CAs desta US; preserve testes que já existam e estejam corretos."}

## Linhas do roteiro (fonte primária: um test() por linha)

\`\`\`json
${JSON.stringify(opts.linhas, null, 1)}
\`\`\`

## Critérios de aceite (texto do Então)

${cas || "(CA não encontrado em requisitos/ — use só o roteiro)"}

## Mapa da UI

Para saber o que cada perfil vê nas telas desta US, use read_json em \`scripts/falhas/MAPA-PERFIL.json\`
(não leia o arquivo inteiro). Telas citadas: ${paths.length ? paths.join(", ") : "(nenhuma)"}.
Helpers: \`scripts/helpers/\` (env.ts, auth.ts, api.ts, massa.ts).

## Entregas

1. \`scripts/tests/${opts.us}.spec.ts\` com um test() por linha do roteiro (regras de tag da skill).
2. \`scripts/falhas/cobertura-parts/${opts.us}.json\` com \`{"casos": [...]}\` no formato de cobertura v2, só desta US.
3. Não grave \`scripts/cobertura.json\` nem specs de outras US. Não rode a suíte.`;
}

/** Junta as partes por US em scripts/cobertura.json, preservando CAs de outras US. */
export function mergeCoverageParts(onLog: (line: string) => void): number {
  const dir = join(scriptsDir(), "falhas", "cobertura-parts");
  if (!existsSync(dir)) return 0;
  const existing = loadCoverageFile()?.casos ?? [];
  const byKey = new Map<string, CoverageCase>(existing.map((c) => [`${c.us}:${c.ca}`, c]));
  let merged = 0;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as { casos?: CoverageCase[] } | CoverageCase[];
      const casos = Array.isArray(raw) ? raw : (raw.casos ?? []);
      for (const c of casos) {
        if (!c?.us || !c?.ca) continue;
        byKey.set(`${c.us}:${c.ca}`, normalizeCase(c));
        merged += 1;
      }
    } catch {
      onLog(`aviso: ${name} em cobertura-parts não é JSON válido — ignorado`);
    }
  }
  if (merged) {
    saveCoverageFile({ version: 2, casos: [...byKey.values()] });
    onLog(`cobertura.json: ${merged} CA(s) juntados das partes por US`);
  }
  return merged;
}

async function runMonolithicGeneration(opts: {
  requisitosPath: string;
  baseUrl: string;
  authKind: AuthKind;
  regenerate: boolean;
  onLog: (line: string) => void;
}): Promise<string> {
  const result = await runLlmAgent({
    system: loadQaSkill(),
    prompt:
      buildGeneratePrompt(opts) +
      "\n## Trabalho grande\n\nSe houver muitas US, use a ferramenta `delegar` (especialista gerador-us) para cada US e só confira o resumo devolvido.\n",
    cwd: workspaceDir(),
    onLog: opts.onLog,
    role: "geracao",
    unit: "gerador:monolitico",
    extraTools: [delegarTool()],
    toolHandler: makeDelegationHandler({ parent: "gerador", onLog: opts.onLog }),
  });
  return result.id;
}

export async function runGenerateAgent(opts: {
  requisitosPath: string;
  baseUrl: string;
  authKind: AuthKind;
  regenerate: boolean;
  onLog: (line: string) => void;
}): Promise<{ agentId: string; runId: string; specs: string[] }> {
  const roteiro = loadRoteiro();
  let runId = "";

  if (!roteiro?.linhas.length) {
    opts.onLog("geração: sem ROTEIRO.json — sessão única (com delegação para sub-agentes)");
    runId = await runMonolithicGeneration(opts);
    mergeCoverageParts(opts.onLog);
  } else {
    if (opts.regenerate && !missionState()?.regenerateSince) markRegenerate();
    const cases = listRequirementCases(requisitosDestDir());
    const plan = planGeneration({ roteiro, cases, regenerate: opts.regenerate });
    const paralelos = subagentConcurrency();
    opts.onLog(
      `geração por US: ${plan.pending.length} a gerar, ${plan.skipped.length} já prontas — ${paralelos} sub-agente(s) por vez`,
    );
    mkdirSync(join(scriptsDir(), "falhas", "cobertura-parts"), { recursive: true });
    const results = await runPool(plan.pending, paralelos, (us) => {
      const linhas = plan.byUs.get(us) ?? [];
      const usCases = cases.filter((c) => c.us === us);
      return runSubagent({
        especialista: "gerador-us",
        unitId: generationUnitId(us),
        label: `Gerar ${us} (${linhas.length} linha(s))`,
        inputHash: generationInputHash(us, linhas, usCases),
        briefing: briefingForUs({ us, linhas, cases, baseUrl: opts.baseUrl, authKind: opts.authKind, regenerate: opts.regenerate }),
        onLog: opts.onLog,
      });
    });
    const failed = results.filter((r) => !r.ok || r.value.status !== "ok").length;
    // Orçamento estourado: devolve o erro para o orquestrador pausar no checkpoint.
    const budgetErr = results.find((r) => !r.ok && (r.error as Error)?.name === "BudgetExceededError");
    mergeCoverageParts(opts.onLog);
    if (budgetErr && !budgetErr.ok) throw budgetErr.error;
    if (failed) {
      opts.onLog(`geração: ${failed} US não concluída(s) — a próxima rodada retoma só elas (sem "Refazer")`);
    } else {
      clearRegenerate();
    }
    runId = `subagentes:${plan.pending.length}`;
  }

  const specs = listSpecFiles();
  if (specs.length === 0) {
    throw new Error("O agente terminou sem criar nenhum *.spec.ts em scripts/tests");
  }
  const cob = join(scriptsDir(), "cobertura.json");
  if (!existsSync(cob)) {
    opts.onLog("aviso: scripts/cobertura.json nao foi gravado — a skill pede cobertura de todos os CAs");
  }

  opts.onLog("auditoria pos-geracao: classificando specs");
  const audit = runCoverageAudit({ onLog: opts.onLog, autoDowngrade: true, strict: false });
  writeCoverageReport({ audit, requisitosPath: opts.requisitosPath });

  return { agentId: "llm", runId, specs };
}
