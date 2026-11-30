import { existsSync, readFileSync } from "node:fs";
import { subscribeUsage } from "../llm/usage.ts";
import { subscribeMissionState } from "../mission-state.ts";
import type { OrchestratorRun } from "../types.ts";
import { startRun } from "../orchestrator.ts";
import { buildResumeGuide, detectResumeArtifacts } from "../resume-guide.ts";
import { applyRunTelemetry } from "../run-telemetry.ts";
import {
  clearAgentTelemetry,
  getAgentTelemetry,
  ingestOrchestratorHint,
  subscribeAgentTelemetry,
} from "../agent-telemetry.ts";
import { config } from "../config.ts";
import type { CoverageReportDetail } from "../coverage-report.ts";
import { isScriptNotice, t } from "../i18n.ts";
import {
  addEvidence,
  buildRunBody,
  listMcpProjects,
  loadModels,
  saveApiKey,
  saveCredentials,
  saveCredentialsFile,
  saveLlmProvider,
  saveModel,
  saveOptions,
  saveRequisitosLocalOrGit,
  saveRequisitosMcp,
  saveUrl,
  saveWebhook,
  stageUses,
  validateMcpRequirementSource,
} from "../setup.ts";
import { readReportLines } from "../open-report.ts";
import { attachKeys, type Key } from "./keys.ts";
import { theme } from "./theme.ts";
import {
  consultMdPath,
  draftAsOptions,
  ensureAccessDrafts,
  listRelatoriosReports,
  refreshReports,
  seedState,
  STEPS,
  type State,
} from "./state.ts";
import { render } from "./render.ts";
import { handleKey } from "./keymap.ts";

let paintTimer: ReturnType<typeof setTimeout> | undefined;

function paintNow(state: State): void {
  process.stdout.write("\x1b[H\x1b[J" + render(state));
}

function schedulePaint(state: State, immediate = false): void {
  if (immediate) {
    if (paintTimer) {
      clearTimeout(paintTimer);
      paintTimer = undefined;
    }
    paintNow(state);
    return;
  }
  if (paintTimer) return;
  paintTimer = setTimeout(() => {
    paintTimer = undefined;
    paintNow(state);
  }, 80);
}

function paint(state: State, immediate = true): void {
  schedulePaint(state, immediate);
}

function pushRunLog(state: State, line: string): void {
  state.log.push(line);
  if (state.log.length > 600) state.log.splice(0, state.log.length - 600);
  state.runTelemetry = applyRunTelemetry(state.runTelemetry, line);
  ingestOrchestratorHint(line);
  if (isScriptNotice(line)) {
    state.flash = line;
    state.flashErr = false;
  }
  schedulePaint(state, false);
}

function appendRunSummary(state: State, run: OrchestratorRun): void {
  state.log.push(`━━ ${t("app.summaryTitle")} ━━`);
  state.log.push(t("app.end", { status: run.status, extra: "" }));
  state.log.push(t("app.rounds", { n: run.rounds }));
  if (run.playwright) {
    const s = run.playwright.stats;
    const total = s.expected + s.unexpected + s.skipped + (s.flaky ?? 0);
    state.log.push(
      t("app.playwrightStats", {
        passed: s.expected,
        failed: s.unexpected,
        skipped: s.skipped,
        total,
      }),
    );
  }
  if (run.stuckCases?.length) {
    state.log.push(t("app.stuckHeader", { n: run.stuckCases.length }));
    for (const c of run.stuckCases) {
      const id = [c.us, c.ca].filter(Boolean).join(" ") || c.title.slice(0, 60);
      state.log.push(t("app.stuckItem", { id, reason: c.reason }));
    }
  }
  if (run.productFindings?.length) {
    state.log.push(t("app.productHeader", { n: run.productFindings.length }));
    for (const p of run.productFindings) {
      const id = [p.us, p.ca].filter(Boolean).join(" ") || p.title.slice(0, 60);
      state.log.push(t("app.productItem", { id, resumo: p.resumo }));
    }
  }
  if (run.matrixMdPath) {
    state.log.push(t("app.matrixPath", { path: run.matrixMdPath }));
  }
  if (run.coverageMdPath) {
    const jsonPath = run.coverageMdPath.replace(/\.md$/i, ".json");
    if (existsSync(jsonPath)) {
      try {
        const detail = JSON.parse(readFileSync(jsonPath, "utf8")) as CoverageReportDetail;
        if (detail.playwright?.skipped.length) {
          state.log.push(t("app.coverageSkippedHeader", { n: detail.playwright.skipped.length }));
          for (const row of detail.playwright.skipped.slice(0, 6)) {
            const id = row.us && row.ca ? `${row.us} ${row.ca}` : row.title.slice(0, 50);
            state.log.push(t("app.coverageSkippedItem", { id, reason: (row.reason ?? "test.skip").slice(0, 90) }));
          }
          if (detail.playwright.skipped.length > 6) {
            state.log.push(t("app.coverageMoreInMd", { n: detail.playwright.skipped.length - 6 }));
          }
        }
        if (detail.playwright?.failed.length) {
          state.log.push(t("app.coverageFailedHeader", { n: detail.playwright.failed.length }));
          for (const row of detail.playwright.failed.slice(0, 4)) {
            const id = row.us && row.ca ? `${row.us} ${row.ca}` : row.title.slice(0, 50);
            const err = (row.error ?? "").split("\n")[0]?.slice(0, 90) ?? "";
            state.log.push(t("app.coverageFailedItem", { id, error: err }));
          }
        }
      } catch {
        /* ignore parse errors */
      }
    }
    state.log.push(t("app.coverageReport", { path: run.coverageMdPath }));
  }
  if (run.triage) {
    state.log.push(
      t("app.triageSummary", {
        classe: run.triage.classe,
        resumo: run.triage.resumo.slice(0, 120),
      }),
    );
  }
  if (run.error) state.log.push(`${t("app.error", { msg: run.error })}`);
  if (run.continuarPath) {
    state.log.push(t("app.continuarSummary", { path: run.continuarPath }));
  }
  if (run.fatalSummaryPath) {
    state.log.push(t("app.fatalSummary", { path: run.fatalSummaryPath }));
  }
  try {
    const guide = buildResumeGuide(run, detectResumeArtifacts());
    state.log.push(t("app.resumeTitle", { title: guide.title }));
    for (const a of guide.actions.slice(0, 4)) {
      state.log.push(t("app.resumeAction", { action: a }));
    }
    state.log.push(t("app.resumeFile"));
  } catch {
    /* ignore */
  }
}

async function saveTab(state: State): Promise<void> {
  const id = STEPS[state.tab];
  state.spin = true;
  try {
    if (id === "chave") {
      const key = state.draft.chave.trim() || config.llmApiKey;
      if (!key) throw new Error(t("chave.needKey"));
      state.flash = t("chave.validating");
      state.flashErr = false;
      paint(state);
      state.models = await saveApiKey({
        provider: state.draft.provider,
        apiKey: key,
        baseUrl: state.draft.llmBaseUrl,
      });
      state.draft.chave = "";
      const idx = state.models.findIndex((m) => m.id === config.llmModel);
      state.modelIndex = idx >= 0 ? idx : 0;
      state.flash = t("chave.ok", { provider: state.draft.provider, n: state.models.length });
      // Estação LLM: com a chave validada, o foco desce para a escolha do modelo (F2).
      state.tab = STEPS.indexOf("modelo");
      state.field = 0;
    } else if (id === "modelo") {
      saveLlmProvider(state.draft.provider, state.draft.llmBaseUrl);
      if (!state.models.length) {
        state.modelsLoading = true;
        paint(state);
        state.models = await loadModels();
        state.modelsLoading = false;
        const idx = state.models.findIndex((m) => m.id === config.llmModel);
        state.modelIndex = idx >= 0 ? idx : 0;
        state.flash = t("modelo.loaded", { n: state.models.length });
      } else {
        const m = state.models[state.modelIndex];
        if (!m) throw new Error(t("modelo.empty"));
        saveModel(m.id);
        state.flash = t("modelo.saved", { id: m.id });
      }
    } else if (id === "requisitos") {
      if (state.draft.reqSourceKind === "mcp") {
        if (!state.draft.mcpServer.trim()) throw new Error(t("reqs.mcpServerField"));
        if (!state.mcpProjects.length) {
          // 1) Ainda não listou: conecta e busca projetos deste servidor (Plane é o único provider hoje).
          state.mcpLoading = true;
          state.mcpValidated = false;
          state.mcpEpicos = [];
          paint(state);
          state.mcpProjects = await listMcpProjects(state.draft.mcpServer.trim(), "plane");
          state.mcpLoading = false;
          if (!state.mcpProjects.length) throw new Error(t("reqs.mcpNoProjects"));
          const idx = state.mcpProjects.findIndex((p) => p.id === state.draft.mcpProjectId);
          state.mcpProjectIndex = idx >= 0 ? idx : 0;
          state.flash = t("reqs.mcpProjectsLoaded", { n: state.mcpProjects.length });
        } else {
          // 2) Projeto destacado com ↑↓: valida (busca+agrupa Épicos) e grava — materializa AGORA.
          const proj = state.mcpProjects[state.mcpProjectIndex];
          if (!proj) throw new Error(t("reqs.mcpNoProjects"));
          state.mcpLoading = true;
          paint(state);
          const cfg = {
            server: state.draft.mcpServer.trim(),
            provider: "plane",
            projectId: proj.id,
            requiredLabels: ["Requisitos"],
          };
          const preview = await validateMcpRequirementSource(cfg);
          state.mcpEpicos = preview.epics;
          state.mcpTotals = {
            fetched: preview.totalFetched,
            considered: preview.totalConsidered,
            dropped: preview.droppedCount,
          };
          state.mcpValidated = true;
          state.mcpLoading = false;
          if (!preview.epics.length) {
            state.flash = t("reqs.mcpNoEpics");
            state.flashErr = true;
            return;
          }
          state.draft.mcpProjectId = proj.id;
          state.draft.mcpProjectName = proj.name;
          const saved = await saveRequisitosMcp(cfg);
          state.flash = t("reqs.mcpSaved", { n: saved.usCount, dir: saved.dir });
        }
      } else {
        saveRequisitosLocalOrGit(state.draft.requisitos, state.draft.gitToken);
        state.draft.gitToken = "";
        state.flash = t("reqs.saved");
      }
    } else if (id === "url") {
      saveUrl(state.draft.url);
      state.flash = t("url.saved");
      // Estação Alvo: com a URL gravada, o foco desce para as credenciais (F5).
      state.tab = STEPS.indexOf("credenciais");
      state.field = 0;
    } else if (id === "credenciais") {
      if (state.draft.credsSource === "file") {
        saveCredentialsFile(state.draft.credentialsFile);
        state.flash = t("creds.fileSaved");
      } else {
        ensureAccessDrafts(state);
        saveCredentials(state.draft.accessCount, state.draft.accesses);
        for (const row of state.draft.accesses) row.senha = "";
        state.flash = t("creds.saved");
      }
    } else if (id === "webhook") {
      saveWebhook(state.draft.webhook, state.draft.webhookProvider);
      state.draft.webhook = "";
      state.flash = config.webhookUrl ? t("webhook.saved") : t("webhook.off");
    } else if (id === "opcoes") {
      saveOptions(draftAsOptions(state));
      state.flash = t("opcoes.saved");
    } else if (id === "app") {
      await runApp(state);
      return;
    } else if (id === "resumos") {
      if (state.reportView) {
        state.reportView = undefined;
        state.flash = t("reports.viewClosed");
        state.flashErr = false;
        return;
      }
      const r =
        state.consultView === "relatorios"
          ? listRelatoriosReports(state.reports)[state.reportIndex]
          : undefined;
      const md = r?.mdPath ?? consultMdPath(state.consultView, state.reports);
      if (!md) {
        state.flash = t("reports.empty");
        state.flashErr = true;
      } else {
        const mdLines = readReportLines(md);
        if (!mdLines.length) {
          state.flash = t("reports.notReadable", { path: md });
          state.flashErr = true;
        } else {
          state.reportView = { path: md, lines: mdLines, scroll: 0 };
          state.flash = t("reports.displayed", { path: md });
          state.flashErr = false;
        }
      }
      return;
    }
    state.flashErr = false;
  } catch (err) {
    state.flashErr = true;
    state.flash = err instanceof Error ? err.message : String(err);
  } finally {
    state.spin = false;
    state.mcpLoading = false;
  }
}

async function runApp(state: State): Promise<void> {
  if (state.running) {
    state.flash = t("app.busy");
    state.flashErr = true;
    return;
  }
  const regen = stageUses(state.missionStage, "regenerate") && state.regenerate;
  const body = buildRunBody(regen, state.missionStage);
  state.running = true;
  state.log = [];
  clearAgentTelemetry();
  state.agentScroll = 0;
  state.agentFollow = true;
  state.lastRun = undefined;
  state.runStartedAt = Date.now();
  state.runTelemetry = { phase: "Preparacao", detail: t("app.runStarting") };
  state.flash = t("app.running");
  state.flashErr = false;
  addEvidence("app", t("app.start", { regen: String(regen), url: body.baseUrl ?? "" }));
  paint(state, true);
  try {
    const run = await startRun(body, {
      wait: true,
      onLog: (line) => {
        pushRunLog(state, line);
      },
    });
    state.lastRun = run;
    refreshReports(state);
    appendRunSummary(state, run);
    addEvidence(
      "app",
      t("app.end", {
        status: run.status,
        extra: run.triage ? ` triagem=${run.triage.classe}` : "",
      }),
    );
    state.flash = t("app.end", { status: run.status, extra: "" });
    state.flashErr = !["passed", "map_complete", "scripts_complete", "complete_with_findings"].includes(run.status);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.log.push(t("app.error", { msg }));
    addEvidence("app", t("app.error", { msg }));
    state.flash = msg;
    state.flashErr = true;
  } finally {
    state.running = false;
    state.runStartedAt = undefined;
    paint(state, true);
  }
}

async function onEnterTab(state: State): Promise<void> {
  if (STEPS[state.tab] === "resumos") {
    refreshReports(state);
    state.flash = t("reports.refreshed", { n: state.reports.length });
    state.flashErr = false;
    return;
  }
  if (STEPS[state.tab] === "modelo" && config.llmApiKey && !state.models.length && !state.modelsLoading) {
    try {
      state.modelsLoading = true;
      paint(state);
      state.models = await loadModels();
      const idx = state.models.findIndex((m) => m.id === config.llmModel);
      state.modelIndex = idx >= 0 ? idx : 0;
      state.flash = t("modelo.loadedShort", { n: state.models.length });
      state.flashErr = false;
    } catch (err) {
      state.flashErr = true;
      state.flash = err instanceof Error ? err.message : String(err);
    } finally {
      state.modelsLoading = false;
    }
  }
}

export async function runTui(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(t("app.needTty"));
  }

  const state = seedState();
  process.stdout.write("\x1b[?1049h\x1b[?25l");

  const restore = () => {
    process.stdout.write("\x1b[?25h\x1b[?1049l" + theme.reset);
  };

  let stopKeys: () => void = () => {};
  const unsubUsage = subscribeUsage(() => schedulePaint(state, false));
  const unsubMission = subscribeMissionState(() => schedulePaint(state, false));
  const unsubAgent = subscribeAgentTelemetry(() => {
    if (state.agentFollow || STEPS[state.tab] === "agente" || state.running) {
      schedulePaint(state, false);
    }
  });
  const spinTimer = setInterval(() => {
    if (state.running || state.spin || state.modelsLoading || getAgentTelemetry().active) {
      state.tick += 1;
      schedulePaint(state, false);
    }
  }, 400);

  const done = new Promise<void>((resolve) => {
    const exit = () => {
      clearInterval(spinTimer);
      unsubAgent();
      unsubUsage();
      unsubMission();
      stopKeys();
      restore();
      resolve();
    };

    const ctx = { exit, paint, saveTab, onEnterTab };

    stopKeys = attachKeys((key: Key) => {
      void handleKey(state, key, ctx);
    });

    process.on("SIGINT", exit);
    process.stdout.on("resize", () => paint(state));
    paint(state);
    void onEnterTab(state).then(() => paint(state));
  });

  await done;
}
