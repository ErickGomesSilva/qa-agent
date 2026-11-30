import type { LlmProvider } from "../llm/types.ts";
import type { OrchestratorRun } from "../types.ts";
import { costChip, missionPanelLines } from "./mission-panel.ts";
import { budgetUsd, formatUsd, usageSnapshot, formatTotals } from "../llm/usage.ts";
import { gatesEnabled } from "../mission-state.ts";
import { LLM_PRESETS } from "../llm/presets.ts";
import { loadContinuar } from "../pause-guide.ts";
import { buildResumeGuide, detectResumeArtifacts } from "../resume-guide.ts";
import { formatElapsed } from "../run-telemetry.ts";
import { formatAgentElapsed, getAgentTelemetry } from "../agent-telemetry.ts";
import { config } from "../config.ts";
import { getLocale, t, type Locale, type MsgKey } from "../i18n.ts";
import {
  evidenceFor,
  getSteps,
  gitTokenConfigured,
  listMcpServerNames,
  missingConfig,
  MISSION_STAGES,
  missionStageMsgKey,
  stageUses,
  type MissionStage,
  type StepId,
  type StepView,
} from "../setup.ts";
import type { RequirementSourceKind } from "../requirements/types.ts";
import { webhookProviderLabel, type WebhookProvider } from "../webhook.ts";
import { listSpecFiles } from "../workspace.ts";
import { formatReportKind, formatReportStats } from "../coverage-list.ts";
import { loadImpedimentsReport } from "../impediments.ts";
import { loadQuarantine } from "../quarantine.ts";
import { lastLabel, listJourneyFiles, loadTraceMatrix } from "../trace-matrix.ts";
import { coalesceLogLines, wrapVisible } from "./text.ts";
import {
  choiceRow,
  chip,
  evidencePanel,
  footer,
  inputField,
  joinColumns,
  modelRow,
  stepHeading,
  styleAgentEvent,
  styleLogLine,
  configRail,
  screenRail,
  tagline,
  wordmark,
} from "./chrome.ts";
import { fill, frame, ink, spinnerFrame, theme, truncateVisible } from "./theme.ts";
import {
  currentAccess,
  effectiveOptionsLine,
  listRelatoriosReports,
  MISSION_FIELDS,
  MISSION_GATES,
  type MissionField,
  PROVIDERS,
  SCREEN_TABS,
  SCREENS,
  screenOf,
  stationIndexOf,
  STATIONS,
  STEPS,
  skippedOptionLabels,
  type State,
} from "./state.ts";

function webhookChips(current: WebhookProvider): string[] {
  const labels: Record<WebhookProvider, string> = {
    discord: t("webhook.providerDiscord"),
    slack: t("webhook.providerSlack"),
    teams: t("webhook.providerTeams"),
    generic: t("webhook.providerGeneric"),
  };
  return PROVIDERS.map((p) => chip(labels[p], current === p));
}


function providerChips(current: LlmProvider): string[] {
  return LLM_PRESETS.map((p, i) => chip(`${i + 1} ${p.label.toUpperCase()}`, current === p.id));
}

function reqSourceChips(current: RequirementSourceKind): string[] {
  return [
    chip(`1 ${t("reqs.sourceLocal").toUpperCase()}`, current === "local"),
    chip(`2 ${t("reqs.sourceGit").toUpperCase()}`, current === "git"),
    chip(`3 ${t("reqs.sourceMcp").toUpperCase()}`, current === "mcp"),
  ];
}

function fmtWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(getLocale(), { hour12: false });
}

function fmtAgentClock(at: number): string {
  const d = new Date(at);
  return d.toLocaleTimeString(getLocale(), { hour12: false });
}

function stageNoteKey(stage: MissionStage): MsgKey {
  if (stage === "map-roteiro") return "opcoes.note.map-roteiro";
  if (stage === "scripts") return "opcoes.note.scripts";
  if (stage === "tests-only") return "opcoes.note.tests-only";
  return "opcoes.note.full";
}

function regenLabel(stage: MissionStage, on: boolean): string {
  if (stage === "map-roteiro") return t(on ? "opcoes.regen.map-roteiro.on" : "opcoes.regen.map-roteiro.off");
  if (stage === "scripts") return t(on ? "opcoes.regen.scripts.on" : "opcoes.regen.scripts.off");
  if (stage === "tests-only") return t("opcoes.regen.tests-only.off");
  return t(on ? "opcoes.regen.full.on" : "opcoes.regen.full.off");
}

function optRow(state: State, label: string, chips: string[], field: number, applies: boolean): string {
  const hint = applies ? t("help.space") : `${t("help.space")} · ${t("opcoes.skipped")}`;
  const row = choiceRow(label, chips, state.field === field, hint);
  return row;
}

function mask(v: string): string {
  if (v.length <= 8) return "********";
  return `${v.slice(0, 4)}...${v.slice(-4)}`;
}

export function evidenceLines(step: StepId, width: number): string[] {
  const items = evidenceFor(step, 8);
  const rows: string[] = [];
  for (const e of items) {
    for (const w of wrapVisible(`  ${fmtWhen(e.at)}  ${e.text}`, Math.max(20, width - 4))) {
      rows.push(ink(w, theme.muted));
    }
  }
  return evidencePanel(t("evidence.title"), rows, t("evidence.empty"), width);
}

export function renderLogPanel(state: State, width: number, height: number): string[] {
  const inner = Math.max(20, width - 2);
  const maxRaw = Math.max(40, (height - 2) * 3);
  const rawTail = state.log.length > maxRaw ? state.log.slice(-maxRaw) : state.log;
  const wrapped: string[] = [];
  for (const raw of coalesceLogLines(rawTail)) {
    const parts = wrapVisible(raw, Math.max(8, inner - 3));
    parts.forEach((w, i) => {
      wrapped.push(i === 0 ? styleLogLine(w, state.tick) : ink(`  ${w}`, theme.muted));
    });
  }
  const body = wrapped.length
    ? wrapped.slice(-Math.max(1, height - 2))
    : [ink(`  ${t("app.logEmpty")}`, theme.muted)];
  return frame(body, width, height, t("app.log"), "double");
}

/** Orçamento e aprovações da Missão. Editáveis só com a rodada parada; gravam no .env. */
export function missionControlLines(state: State, width: number): string[] {
  const editable = !state.running;
  const focused = (f: MissionField) => editable && MISSION_FIELDS[state.field] === f;
  const mark = (f: MissionField) => (focused(f) ? ink("▸", theme.accentHi) : ink("·", theme.muted));
  const label = (f: MissionField, text: string) =>
    ink(text.padEnd(16), focused(f) ? theme.accentHi : theme.fg);
  const lines: string[] = [ink(t(editable ? "missao.controls" : "missao.controlsRunning"), theme.muted)];

  if (editable) {
    lines.push(`${mark("iniciar")} ${ink(t("missao.start"), focused("iniciar") ? theme.accentHi : theme.fg)}`);
  }

  const saved = budgetUsd();
  const budgetValue = focused("orcamento")
    ? ink(` [ ${state.draft.budget}▍ ]`, theme.accentHi)
    : saved !== undefined
      ? ink(` ${formatUsd(saved)}`, theme.fg)
      : ink(` ${t("missao.budgetNone")}`, theme.muted);
  const budgetHint = focused("orcamento") ? `  ${ink(t("missao.budgetHint"), theme.muted)}` : "";
  lines.push(truncateVisible(`${mark("orcamento")} ${label("orcamento", t("missao.budget"))} ${budgetValue}${budgetHint}`, width));

  const gates = gatesEnabled();
  for (const gate of MISSION_GATES) {
    const on = gates.includes(gate);
    const text = gate === "roteiro" ? t("missao.gateRoteiro") : t("missao.gateSpecs");
    const value = on
      ? chip(gate === "roteiro" ? t("missao.gateRoteiroOn") : t("missao.gateSpecsOn"), true)
      : chip(t("missao.no"), false);
    lines.push(truncateVisible(`${mark(gate)} ${label(gate, text)} ${value}`, width));
  }
  return lines;
}

export function boardLines(state: State, width: number): string[] {
  const lines: string[] = [];
  for (const w of wrapVisible(t("app.intro"), Math.max(12, width))) {
    lines.push(ink(w, theme.muted));
  }
  lines.push("");
  lines.push(...missionControlLines(state, width));
  lines.push("");
  const configSteps = getSteps().filter((x) => x.id !== "app" && x.id !== "resumos" && x.id !== "agente");
  const configOk = missingConfig().length === 0;
  if (configOk) {
    // Configuração é feita uma vez: aqui vira uma linha, e o espaço vai para a missão.
    lines.push(`${ink("◆", theme.ok)} ${ink("Configuração completa", theme.fg)} ${ink(`(F1–F${configSteps.length} para revisar)`, theme.muted)}`);
  }
  for (const st of configOk ? [] : getSteps().filter((x) => x.id !== "app")) {
    const optional = st.id === "opcoes" || st.id === "webhook";
    const on = st.done || optional;
    const lamp = on ? ink("◆", theme.ok) : ink("○", theme.warn);
    const fkey = ink(`F${st.f}`, theme.accent);
    const title = ink(st.title.padEnd(10), theme.fg);
    const summary = ink(st.summary, theme.muted);
    lines.push(`${lamp} ${fkey} ${title} ${summary}`);
  }
  lines.push("");
  const stage = state.missionStage;
  const regenOn = stageUses(stage, "regenerate") && state.regenerate;
  lines.push(
    `${ink("▸", theme.accent)} ${ink(t("app.stageNow", { stage: t(missionStageMsgKey(stage)) }), theme.accentHi)} ${ink("(F7)", theme.muted)}`,
  );
  lines.push(ink(`  ${t("app.stageReadonly")}`, theme.muted));
  lines.push(
    `${ink("▸", theme.accent)} ${ink(t("app.specs", { n: listSpecFiles().length, regen: regenOn ? t("app.regenYes") : t("common.no"), slug: config.projectSlug }), theme.fg)}`,
  );
  lines.push(`${ink("·", theme.muted)} ${ink(effectiveOptionsLine(state), theme.muted)}`);
  const skipped = skippedOptionLabels(state);
  if (skipped.length) {
    lines.push(ink(`  ${t("app.ignored", { list: skipped.join(", ") })}`, theme.warn));
  }
  const miss = missingConfig();
  lines.push("");
  if (!miss.length) {
    lines.push(...missionPanelLines({ width, tick: state.tick, maxUnits: state.running ? 8 : 5 }));
    lines.push("");
  }
  const recent = state.running ? [] : state.reports.slice(0, 3);
  if (recent.length) {
    lines.push(ink(t("app.recentReports"), theme.muted));
    for (const r of recent) {
      const tag = ink(`[${formatReportKind(r)}]`, theme.info);
      lines.push(`  · ${tag} ${ink(r.projectSlug, theme.fg)} — ${fmtWhen(r.modifiedAt)} ${ink("(F9)", theme.muted)}`);
    }
    lines.push("");
  }
  if (state.running) {
    const elapsed = formatElapsed(state.runStartedAt);
    lines.push(
      `${ink(spinnerFrame(state.tick), theme.info)} ${ink(t("app.running"), theme.info)} ${ink(`· ${elapsed}`, theme.muted)}`,
    );
    if (state.runTelemetry.phase) {
      lines.push(ink(`  ${t("app.phase")}: ${state.runTelemetry.phase}`, theme.accentHi));
    }
    if (state.runTelemetry.detail) {
      for (const w of wrapVisible(state.runTelemetry.detail, Math.max(12, width - 4))) {
        lines.push(ink(`  ${w}`, theme.muted));
      }
    }
    const grep = state.draft.grep.trim();
    lines.push(
      ink(`  ${t("app.grepFilter", { grep: grep || t("app.grepAll") })}`, theme.muted),
    );
    lines.push(ink(`  ${t("app.pauseHint")}`, theme.warn));
  } else if (miss.length) {
    lines.push(ink(`× ${t("app.missing", { list: miss.join(" · ") })}`, theme.err));
  } else {
    const cont = loadContinuar();
    if (cont) {
      lines.push(ink(`◆ ${t("app.continuarPending", { phase: cont.lastPhase.slice(0, 50) })}`, theme.warn));
    } else if (state.lastRun) {
      try {
        const guide = buildResumeGuide(state.lastRun, detectResumeArtifacts());
        lines.push(ink(`◆ ${guide.title}`, theme.warn));
        for (const a of guide.actions.slice(0, 2)) {
          for (const w of wrapVisible(`→ ${a}`, Math.max(12, width - 2))) {
            lines.push(ink(`  ${w}`, theme.muted));
          }
        }
        lines.push(ink(`  ${t("app.resumeHintFile")}`, theme.info));
      } catch {
        lines.push(ink(`◆ ${t("app.ready")}`, theme.ok));
      }
    } else {
      lines.push(ink(`◆ ${t("app.ready")}`, theme.ok));
    }
  }
  return lines;
}

/** Resumo da última rodada desta sessão, no topo da tela Resultados. */
export function lastRunLines(run: OrchestratorRun, width: number): string[] {
  const ok = run.status === "passed" || run.status.endsWith("_complete");
  const lines: string[] = [
    `  ${ink(ok ? "◆" : "○", ok ? theme.ok : theme.warn)} ${ink(t("results.lastRun", { status: run.status, rounds: run.rounds }), theme.accentHi, theme.bold)}`,
  ];
  if (run.playwright) {
    const st = run.playwright.stats;
    const total = st.expected + st.unexpected + st.skipped + (st.flaky ?? 0);
    lines.push(
      ink(`    ${t("app.playwrightStats", { passed: st.expected, failed: st.unexpected, skipped: st.skipped, total })}`, theme.fg),
    );
  }
  const cost = usageSnapshot().total;
  const parts = [
    t("results.stuck", { n: run.stuckCases?.length ?? 0 }),
    t("results.produto", { n: run.productFindings?.length ?? 0 }),
  ];
  if (cost.calls > 0) parts.push(t("results.cost", { cost: formatUsd(cost.costUsd) }));
  lines.push(ink(`    ${parts.join("   ·   ")}`, (run.stuckCases?.length || run.productFindings?.length) ? theme.warn : theme.muted));
  return lines.map((l) => truncateVisible(l, width + 2));
}

export function renderResumosTab(state: State, width: number, rows: number): string[] {
  const inner = Math.max(12, width - 4);
  const lines: string[] = [];
  /** Linha do item selecionado, para a rolagem manter o item à vista. */
  let focusLine = -1;

  if (state.reportView) {
    const rv = state.reportView;
    const maxRows = Math.max(6, rows - 5);
    for (const w of wrapVisible(t("reports.viewing", { path: rv.path }), inner)) {
      lines.push(ink(`  ${w}`, theme.accentHi));
    }
    lines.push(ink(`  ${t("reports.viewHint")}`, theme.muted), "");
    const slice = rv.lines.slice(rv.scroll, rv.scroll + maxRows - 3);
    for (const raw of slice) {
      const text = raw.length ? raw : " ";
      for (const w of wrapVisible(text, inner - 2)) {
        lines.push(`  ${w}`);
      }
    }
    const end = Math.min(rv.scroll + slice.length, rv.lines.length);
    lines.push("");
    lines.push(ink(`  ${t("reports.viewScroll", { from: rv.scroll + 1, to: end, total: rv.lines.length })}`, theme.muted));
    return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
  }

  for (const w of wrapVisible(t("reports.intro"), inner)) {
    lines.push(ink(`  ${w}`, theme.muted));
  }
  lines.push("");
  if (state.lastRun) {
    lines.push(...lastRunLines(state.lastRun, inner));
    lines.push("");
  }
  lines.push(
    choiceRow(
      t("consult.view"),
      [
        chip(`1 ${t("consult.relatorios")}`, state.consultView === "relatorios"),
        chip(`2 ${t("consult.matriz")}`, state.consultView === "matriz"),
        chip(`3 ${t("consult.quarentena")}`, state.consultView === "quarentena"),
        chip(`4 ${t("consult.jornadas")}`, state.consultView === "jornadas"),
        chip(`5 ${t("consult.problemas")}`, state.consultView === "problemas"),
      ],
      true,
      t("help.hint16"),
    ),
  );
  lines.push(ink(`  ${t("consult.openMd")}`, theme.muted));
  lines.push("");

  if (state.consultView === "problemas") {
    const p = loadImpedimentsReport();
    if (!p || !p.itens.length) {
      lines.push(ink(`  ${t("consult.problemasEmpty")}`, theme.warn));
    } else {
      lines.push(
        ink(
          `  ${t("consult.problemasCounts", {
            total: p.totais.total,
            bloqueio: p.totais.bloqueio,
            produto: p.totais.produto,
            falha: p.totais.falha,
            aviso: p.totais.aviso,
          })}`,
          theme.accentHi,
        ),
      );
      lines.push("");
      const maxRows = Math.max(4, rows - 14);
      const start = Math.max(0, state.consultIndex - Math.floor(maxRows / 2));
      const slice = p.itens.slice(start, start + maxRows);
      slice.forEach((item, i) => {
        const idx = start + i;
        const selected = idx === state.consultIndex;
        const mark = selected ? ink("▸", theme.accentHi) : ink("·", theme.muted);
        const id = [item.us, item.ca].filter(Boolean).join(" ") || item.titulo.slice(0, 28);
        const tone =
          item.severity === "bloqueio" || item.severity === "falha" || item.severity === "produto"
            ? theme.warn
            : theme.muted;
        if (selected) focusLine = lines.length;
        lines.push(
          `  ${mark} ${ink(`[${item.severity}]`, tone)} ${ink(id, selected ? theme.accentHi : theme.fg)} ${ink(item.categoria, theme.info)}`,
        );
        if (selected) {
          for (const w of wrapVisible(item.detalhe, inner - 6).slice(0, 3)) {
            lines.push(ink(`      ${w}`, theme.muted));
          }
          lines.push(ink(`      → ${item.proximoPasso.slice(0, inner - 8)}`, theme.info));
        }
      });
    }
    return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
  }

  if (state.consultView === "matriz") {
    const m = loadTraceMatrix();
    if (!m) {
      lines.push(ink(`  ${t("consult.matrizEmpty")}`, theme.warn));
    } else {
      lines.push(
        ink(
          `  ${t("consult.matrizCounts", {
            total: m.counts.total,
            passed: m.counts.passed,
            failed: m.counts.failed,
            never: m.counts.never,
            stuck: m.counts.stuck,
            produto: m.counts.produto,
            na: m.counts.na,
          })}`,
          theme.accentHi,
        ),
      );
      lines.push("");
      const maxRows = Math.max(4, rows - 14);
      const start = Math.max(0, state.consultIndex - Math.floor(maxRows / 2));
      const slice = m.rows.slice(start, start + maxRows);
      slice.forEach((r, i) => {
        const idx = start + i;
        const selected = idx === state.consultIndex;
        const mark = selected ? ink("▸", theme.accentHi) : ink("·", theme.muted);
        const id = [r.us, r.ca || r.rn].filter(Boolean).join(" ") || r.title.slice(0, 28);
        const tone =
          r.last === "passed"
            ? theme.ok
            : r.last === "stuck" || r.last === "produto" || r.last === "failed"
              ? theme.warn
              : theme.muted;
        if (selected) focusLine = lines.length;
        lines.push(`  ${mark} ${ink(id.padEnd(22), selected ? theme.accentHi : theme.fg)} ${ink(`[${r.kind}]`, theme.info)} ${ink(lastLabel(r.last), tone)}`);
      });
    }
    return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
  }

  if (state.consultView === "quarentena") {
    const q = loadQuarantine();
    if (!q.cases.length) {
      lines.push(ink(`  ${t("consult.quarentenaEmpty")}`, theme.warn));
    } else {
      q.cases.forEach((c, i) => {
        const selected = i === state.consultIndex;
        const mark = selected ? ink("▸", theme.accentHi) : ink("★", theme.warn);
        const id = [c.us, c.ca].filter(Boolean).join(" ") || c.title.slice(0, 40);
        if (selected) focusLine = lines.length;
        lines.push(`  ${mark} ${ink(id, selected ? theme.accentHi : theme.warn)}`);
        lines.push(ink(`      ${c.reason}`, theme.muted));
      });
    }
    return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
  }

  if (state.consultView === "jornadas") {
    const files = listJourneyFiles();
    const m = loadTraceMatrix();
    const jrows = m?.rows.filter((r) => r.kind === "jornada") ?? [];
    if (!files.length && !jrows.length) {
      lines.push(ink(`  ${t("consult.jornadaEmpty")}`, theme.warn));
    }
    for (const f of files) {
      lines.push(`  ${ink("▸", theme.accentHi)} ${ink("JORNADA.md", theme.fg)} ${ink(fmtWhen(f.modifiedAt), theme.muted)}`);
      lines.push(ink(`      ${f.mdPath}`, theme.info));
    }
    for (const r of jrows) {
      lines.push(`  ${ink("·", theme.muted)} ${ink(r.title.slice(0, inner - 8), theme.fg)} ${ink(lastLabel(r.last), theme.info)}`);
    }
    return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
  }

  const list = listRelatoriosReports(state.reports);
  if (!list.length) {
    lines.push(ink(`  ${t("reports.empty")}`, theme.warn));
    lines.push(ink(`  ${t("reports.emptyHint")}`, theme.muted));
  } else {
    lines.push(ink(`  ${t("reports.count", { n: list.length })}`, theme.fg));
    lines.push("");
    const maxRows = Math.max(4, rows - 12);
    const start = Math.max(0, state.reportIndex - Math.floor(maxRows / 2));
    const slice = list.slice(start, start + maxRows);
    slice.forEach((r, i) => {
      const idx = start + i;
      const selected = idx === state.reportIndex;
      const mark = selected ? ink("▸", theme.accentHi) : ink("·", theme.muted);
      const kind = ink(
        `[${formatReportKind(r)}]`,
        r.kind === "k6" ? theme.info : r.kind === "falha-fatal" ? theme.warn : theme.accent,
      );
      const title = ink(r.projectSlug.padEnd(14), selected ? theme.accentHi : theme.fg);
      const when = ink(fmtWhen(r.modifiedAt), theme.muted);
      const stats = formatReportStats(r);
      if (selected) focusLine = lines.length;
      lines.push(`  ${mark} ${kind} ${title} ${when}`);
      if (stats) lines.push(ink(`      ${stats}`, theme.muted));
      if (selected) {
        for (const w of wrapVisible(r.mdPath, inner - 6)) {
          lines.push(ink(`      ${w}`, theme.info));
        }
      }
    });
  }
  return frame(scrollToFocus(lines, focusLine, rows - 2), width, rows, t("tab.resumos"), "heavy");
}

export function renderAppTab(state: State, width: number, rows: number): string[] {
  const split = width >= 110 && rows >= 12;
  if (split) {
    const leftW = Math.max(36, Math.floor(width * 0.4));
    const rightW = width - leftW;
    const inner = Math.max(12, leftW - 4);
    const left = frame(boardLines(state, inner), leftW, rows, t("app.board"), "heavy");
    const right = renderLogPanel(state, rightW, rows);
    return joinColumns(left, right, leftW, rightW);
  }
  const board = boardLines(state, Math.max(12, width - 4));
  // Parada, a telemetria está quieta: o quadro (com orçamento e aprovações) ganha mais altura.
  const share = state.running ? 0.48 : 0.7;
  const boardH = Math.min(board.length + 2, Math.max(8, Math.floor(rows * share)));
  const logH = Math.max(6, rows - boardH);
  return [...frame(board, width, boardH, t("app.board"), "heavy"), ...renderLogPanel(state, width, logH)];
}

export function renderAgenteTab(state: State, width: number, rows: number): string[] {
  const inner = Math.max(12, width - 4);
  const snap = getAgentTelemetry();
  const lines: string[] = [];

  for (const w of wrapVisible(t("agente.intro"), inner)) {
    lines.push(ink(`  ${w}`, theme.muted));
  }
  lines.push("");
  lines.push(
    ink(
      `  ${t("agente.meta", {
        provider: snap.provider || "—",
        model: (snap.model || "—").slice(0, 28),
        phase: (snap.phase || "—").slice(0, 40),
        tools: snap.toolCount,
        round: snap.round,
        elapsed: formatAgentElapsed(),
        live: snap.active ? t("agente.liveWord") : "",
      })}`,
      snap.active ? theme.info : theme.muted,
    ),
  );
  lines.push(
    ink(
      `  ${snap.active ? t("agente.sessionActive") : t("agente.sessionEnded")}`,
      snap.active ? theme.ok : theme.muted,
    ),
  );
  const usage = usageSnapshot();
  if (usage.total.calls) lines.push(ink(`  custo da rodada: ${formatTotals(usage.total)}`, theme.muted));
  lines.push(
    ink(`  ${state.agentFollow ? t("agente.followOn") : t("agente.followOff")}`, theme.muted),
  );
  lines.push("");

  if (!snap.events.length) {
    lines.push(ink(`  ${t("agente.empty")}`, theme.warn));
    return frame(lines, width, rows, t("tab.agente"), "heavy");
  }

  const headerUsed = lines.length + 2;
  const maxRows = Math.max(4, rows - headerUsed);
  const total = snap.events.length;
  const start = state.agentFollow
    ? Math.max(0, total - maxRows)
    : Math.min(Math.max(0, state.agentScroll), Math.max(0, total - maxRows));
  state.agentScroll = start;
  const slice = snap.events.slice(start, start + maxRows);

  for (const ev of slice) {
    const clock = ink(fmtAgentClock(ev.at), theme.muted);
    lines.push(`  ${clock} ${styleAgentEvent(ev.kind, ev.text.slice(0, Math.max(20, inner - 12)), state.tick)}`);
  }

  return frame(lines, width, rows, t("tab.agente"), "heavy");
}

export type BodyOpts = {
  /** Recebe a linha do campo em foco (para a rolagem do corpo). */
  focus?: { line: number };
  /** false omite o bloco de evidências (seção de cima de uma estação fundida). */
  evidence?: boolean;
};

export function tabBody(
  state: State,
  id: StepId,
  width: number,
  bodyRows: number,
  opts: BodyOpts = {},
): string[] {
  const lines: string[] = [];
  const focusAt = (n: number) => {
    if (opts.focus && state.field === n) opts.focus.line = lines.length;
  };
  const evidenceBlock = (step: StepId, w: number): string[] =>
    opts.evidence === false ? [] : evidenceLines(step, w);
  const pushMuted = (s: string) => {
    for (const w of wrapVisible(s, Math.max(12, width - 2))) lines.push(`  ${ink(w, theme.muted)}`);
  };

  if (id === "chave") {
    pushMuted(t("chave.intro1"));
    pushMuted(t("chave.intro2"));
    pushMuted(
      t("common.current") +
        ": " +
        (config.llmApiKey ? `${config.llmProvider} ${mask(config.llmApiKey)}` : t("common.notSaved")),
    );
    lines.push("");
    focusAt(0);
    lines.push(choiceRow(t("chave.provider"), providerChips(state.draft.provider), state.field === 0, t("help.hint16")));
    lines.push("");
    if (state.draft.provider !== "cursor") {
      focusAt(1);
      lines.push(...inputField(t("chave.baseUrl"), state.draft.llmBaseUrl, state.field === 1, width));
      lines.push("");
      focusAt(2);
      lines.push(...inputField(t("chave.apiKey"), state.draft.chave, state.field === 2, width, true));
    } else {
      focusAt(1);
      lines.push(...inputField(t("chave.apiKeyCursor"), state.draft.chave, state.field === 1, width, true));
    }
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  if (id === "modelo") {
    pushMuted(t("modelo.intro"));
    pushMuted(
      t("common.current") +
        ": " +
        `${config.llmProvider} ${config.llmModel || t("common.none")}`,
    );
    lines.push("");
    // Provedor e URL base ficam só na seção da chave (F1); aqui é só a lista de modelos.
    if (state.modelsLoading) {
      lines.push(`  ${ink(spinnerFrame(state.tick), theme.info)} ${ink(t("modelo.loading"), theme.info)}`);
    } else if (!config.llmApiKey) {
      lines.push(`  ${ink("○", theme.warn)} ${ink(t("modelo.needKey"), theme.warn)}`);
    } else if (!state.models.length) {
      lines.push(`  ${ink("▸", theme.accent)} ${ink(t("modelo.pressEnter"), theme.fg)}`);
    } else {
      // Reserva: cabeçalho já em `lines` + contador + dica; evita cortar o item selecionado
      const footerHint = 1;
      const countLine = 1;
      const listH = Math.max(4, bodyRows - lines.length - countLine - footerHint);
      const half = Math.floor(listH / 2);
      let start = Math.max(0, state.modelIndex - half);
      if (start + listH > state.models.length) start = Math.max(0, state.models.length - listH);
      const slice = state.models.slice(start, start + listH);
      const moreAbove = start > 0 ? ` ↑${start}` : "";
      const moreBelow =
        start + slice.length < state.models.length
          ? ` ↓${state.models.length - (start + slice.length)}`
          : "";
      lines.push(
        `  ${ink(`${state.modelIndex + 1}/${state.models.length}${moreAbove}${moreBelow}  ${t("modelo.scrollHint")}`, theme.muted)}`,
      );
      slice.forEach((m, i) => {
        const abs = start + i;
        const label = m.displayName && m.displayName !== m.id ? `${m.id}  ${m.displayName}` : m.id;
        if (abs === state.modelIndex && opts.focus) opts.focus.line = lines.length;
        lines.push(modelRow(label, abs === state.modelIndex, Math.max(24, width - 2)));
      });
    }
    // Lista longa: não empurrar evidência (ela roubava altura e o clip cortava modelos)
    if (state.models.length <= 8) {
      lines.push("");
      const ev = evidenceFor(id, 2);
      if (ev.length) {
        const rows = ev.flatMap((e) =>
          wrapVisible(`  ${fmtWhen(e.at)}  ${e.text}`, width - 4).map((w) => ink(w, theme.muted)),
        );
        lines.push(...evidencePanel(t("evidence.title"), rows, t("evidence.empty"), width));
      }
    }
    return lines.slice(0, bodyRows);
  }

  if (id === "requisitos") {
    pushMuted(t("reqs.intro"));
    lines.push("");
    focusAt(0);
    lines.push(choiceRow(t("reqs.source"), reqSourceChips(state.draft.reqSourceKind), state.field === 0, t("help.hint16")));
    lines.push("");

    if (state.draft.reqSourceKind !== "mcp") {
      focusAt(1);
      lines.push(...inputField(t("reqs.field"), state.draft.requisitos, state.field === 1, width));
      lines.push("");
      focusAt(2);
      lines.push(...inputField(t("reqs.tokenField"), state.draft.gitToken, state.field === 2, width, true));
      pushMuted(gitTokenConfigured() ? t("reqs.tokenOn") : t("reqs.tokenOff"));
      pushMuted(t("reqs.tokenHint"));
      lines.push("");
      lines.push(...evidenceBlock(id, width));
      return lines;
    }

    // --- Fonte MCP ---
    const servers = listMcpServerNames();
    focusAt(1);
    lines.push(...inputField(t("reqs.mcpServerField"), state.draft.mcpServer, state.field === 1, width));
    if (!servers.length) {
      pushMuted(t("reqs.mcpNoServers"));
    } else {
      pushMuted(t("reqs.mcpServersHint", { list: servers.join(", ") }));
    }
    lines.push("");

    if (state.mcpLoading) {
      lines.push(ink(`  ${spinnerFrame(state.tick)} ${t("reqs.mcpValidating")}`, theme.info));
    } else if (state.mcpValidated && state.mcpEpicos.length) {
      lines.push(ink(`  ${t("reqs.mcpEpicsTitle")}`, theme.accentHi, theme.bold));
      for (const e of state.mcpEpicos.slice(0, 10)) {
        lines.push(
          ink(t("reqs.mcpEpicRow", { key: e.key, title: e.title.slice(0, 48), features: e.featureCount, us: e.usCount }), theme.fg),
        );
      }
      if (state.mcpTotals) {
        lines.push(
          ink(
            `  ${t("reqs.mcpTotals", { considered: state.mcpTotals.considered, fetched: state.mcpTotals.fetched, dropped: state.mcpTotals.dropped })}`,
            theme.muted,
          ),
        );
      }
      pushMuted(t("reqs.mcpRehint"));
    } else if (state.mcpValidated) {
      pushMuted(t("reqs.mcpNoEpics"));
    } else if (!state.mcpProjects.length) {
      pushMuted(t("reqs.mcpPressEnterProjects"));
    } else {
      lines.push(ink(`  ${t("reqs.mcpProjectsLoaded", { n: state.mcpProjects.length })}`, theme.info));
      const listH = 8;
      let start = Math.max(0, state.mcpProjectIndex - Math.floor(listH / 2));
      if (start + listH > state.mcpProjects.length) start = Math.max(0, state.mcpProjects.length - listH);
      const slice = state.mcpProjects.slice(start, start + listH);
      for (let i = 0; i < slice.length; i++) {
        const proj = slice[i]!;
        const real = start + i;
        lines.push(modelRow(`${proj.name}  (${proj.id.slice(0, 8)})`, real === state.mcpProjectIndex, Math.max(20, width - 4)));
      }
    }
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  if (id === "url") {
    pushMuted(t("url.intro"));
    lines.push("");
    focusAt(0);
    lines.push(...inputField(t("url.field"), state.draft.url, state.field === 0, width));
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  if (id === "credenciais") {
    const access = currentAccess(state);
    pushMuted(t("creds.intro"));
    lines.push("");
    focusAt(0);
    lines.push(
      choiceRow(
        t("creds.source"),
        [
          chip(`1 ${t("creds.sourceManual").toUpperCase()}`, state.draft.credsSource === "manual"),
          chip(`2 ${t("creds.sourceFile").toUpperCase()}`, state.draft.credsSource === "file"),
        ],
        state.field === 0,
        t("help.hint12"),
      ),
    );

    if (state.draft.credsSource === "file") {
      lines.push("");
      focusAt(1);
      lines.push(...inputField(t("creds.fileField"), state.draft.credentialsFile, state.field === 1, width));
      lines.push(ink(`  ${t("creds.fileHint")}`, theme.muted));
      lines.push("");
      lines.push(...evidenceBlock(id, width));
      return lines;
    }

    lines.push("");
    focusAt(1);
    lines.push(
      choiceRow(
        t("creds.count"),
        [chip(String(state.draft.accessCount), state.field === 1)],
        state.field === 1,
        "← →",
      ),
    );
    if (state.draft.accessCount > 1) {
      lines.push("");
      focusAt(2);
      lines.push(
        choiceRow(
          t("creds.access"),
          [chip(`${state.draft.accessIndex + 1} / ${state.draft.accessCount}`, state.field === 2)],
          state.field === 2,
          "← →",
        ),
      );
    }
    lines.push("");
    focusAt(3);
    lines.push(
      choiceRow(
        t("creds.type"),
        [
          chip(`1 ${t("step.email").toUpperCase()}`, access.authKind === "email"),
          chip(`2 ${t("creds.cpf")}`, access.authKind === "cpf"),
        ],
        state.field === 3,
        t("help.hint12"),
      ),
    );
    lines.push("");
    focusAt(4);
    lines.push(...inputField(t("creds.label"), access.label, state.field === 4, width));
    lines.push(ink(`  ${t("creds.labelHint")}`, theme.muted));
    lines.push("");
    focusAt(5);
    lines.push(
      ...inputField(
        access.authKind === "cpf" ? t("creds.cpf") : t("creds.email"),
        access.login,
        state.field === 5,
        width,
      ),
    );
    lines.push("");
    focusAt(6);
    lines.push(...inputField(t("creds.password"), access.senha, state.field === 6, width, true));
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  if (id === "webhook") {
    pushMuted(t("webhook.intro"));
    pushMuted(
      t("common.current") +
        ": " +
        (config.webhookUrl
          ? `${webhookProviderLabel(config.webhookProvider)} ${mask(config.webhookUrl)}`
          : t("common.off")),
    );
    lines.push("");
    focusAt(0);
    lines.push(
      choiceRow(t("webhook.provider"), webhookChips(state.draft.webhookProvider), state.field === 0, t("help.hint12")),
    );
    lines.push("");
    focusAt(1);
    lines.push(...inputField(t("webhook.field"), state.draft.webhook, state.field === 1, width, true));
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  if (id === "opcoes") {
    pushMuted(t("opcoes.intro"));
    lines.push("");
    const stageParts = MISSION_STAGES.map((sid, i) => {
      const label = `${i + 1} ${t(missionStageMsgKey(sid))}`;
      return chip(label, sid === state.missionStage);
    });
    focusAt(0);
    lines.push(choiceRow(t("opcoes.stage"), stageParts, state.field === 0, t("opcoes.stageHint")));
    lines.push(ink(`  ${t(stageNoteKey(state.missionStage))}`, theme.muted));
    lines.push("");
    const regenOn = stageUses(state.missionStage, "regenerate") && state.regenerate;
    focusAt(1);
    lines.push(
      choiceRow(
        t("opcoes.regen"),
        [chip(regenLabel(state.missionStage, regenOn), state.field === 1)],
        state.field === 1,
        stageUses(state.missionStage, "regenerate")
          ? t("help.space")
          : `${t("help.space")} · ${t("opcoes.skipped")}`,
      ),
    );
    lines.push("");
    focusAt(2);
    lines.push(optRow(state, t("opcoes.runAll"), [state.draft.runAll ? chip(t("opcoes.runAllOn"), true) : chip(t("opcoes.runAllOff"), true)], 2, true));
    lines.push("");
    focusAt(3);
    lines.push(optRow(state, t("opcoes.autoResume"), [state.draft.autoResume ? chip(t("opcoes.resumeOn"), true) : chip(t("opcoes.resumeOff"), true)], 3, stageUses(state.missionStage, "autoResume")));
    lines.push("");
    focusAt(4);
    lines.push(optRow(state, t("opcoes.k6"), [state.draft.k6Enabled ? chip(t("opcoes.k6On"), true) : chip(t("opcoes.k6Off"), true)], 4, stageUses(state.missionStage, "k6")));
    lines.push("");
    focusAt(5);
    lines.push(optRow(state, t("opcoes.massa"), [state.draft.massaEnabled ? chip(t("opcoes.massaOn"), true) : chip(t("opcoes.massaOff"), true)], 5, stageUses(state.missionStage, "massa")));
    lines.push("");
    focusAt(6);
    lines.push(optRow(state, t("opcoes.tour"), [state.draft.tourEnabled ? chip(t("opcoes.tourOn"), true) : chip(t("opcoes.tourOff"), true)], 6, stageUses(state.missionStage, "tour")));
    lines.push("");
    focusAt(7);
    lines.push(optRow(state, t("opcoes.headed"), [state.draft.headed ? chip(t("opcoes.headedOn"), true) : chip(t("opcoes.headedOff"), true)], 7, stageUses(state.missionStage, "headed")));
    lines.push("");
    const prod = state.draft.continueOnProduto
      ? chip(t("opcoes.continueProdutoOn"), true)
      : chip(t("opcoes.continueProdutoOff"), true);
    focusAt(8);
    lines.push(optRow(state, t("opcoes.continueProduto"), [prod], 8, stageUses(state.missionStage, "continueOnProduto")));
    lines.push("");
    const ret = state.draft.retestQuarantine ? chip(t("opcoes.retestOn"), true) : chip(t("opcoes.retestOff"), true);
    focusAt(9);
    lines.push(optRow(state, t("opcoes.retest"), [ret], 9, stageUses(state.missionStage, "retest")));
    lines.push("");
    focusAt(10);
    lines.push(...inputField(t("opcoes.grep"), state.draft.grep, state.field === 10, width));
    if (!stageUses(state.missionStage, "grep")) {
      lines.push(ink(`  ${t("opcoes.skipped")}`, theme.warn));
    }
    lines.push("");
    lines.push(...evidenceBlock(id, width));
    return lines;
  }

  return lines;
}

/** Corta o corpo na altura útil mantendo o campo em foco à vista, com setas indicando o que ficou de fora. */
export function scrollToFocus(lines: string[], focusLine: number, rows: number, anchor = 0): string[] {
  if (lines.length <= rows) return lines;
  // Prefere começar no título da seção ativa (anchor) se o foco couber a partir dali.
  const wanted =
    focusLine < 0
      ? anchor - 1
      : focusLine - anchor < rows - 6
        ? anchor - 1
        : focusLine - Math.floor(rows / 3);
  const start = Math.max(0, Math.min(lines.length - rows, wanted));
  const view = lines.slice(start, start + rows);
  const below = lines.length - (start + rows);
  if (start > 0) view[0] = `  ${ink(t("body.moreAbove", { n: start }), theme.muted)}`;
  if (below > 0) view[view.length - 1] = `  ${ink(t("body.moreBelow", { n: below }), theme.muted)}`;
  return view;
}

/** Corpo da estação da tela Configurar: uma seção por aba (duas nas estações fundidas). */
export function configBody(state: State, steps: StepView[], width: number, bodyRows: number): string[] {
  const station = STATIONS[stationIndexOf(state.tab)];
  if (!station) return [];
  const merged = station.tabs.length > 1;
  const lines: string[] = [];
  let focusLine = -1;
  let anchor = 0;
  station.tabs.forEach((tab, i) => {
    const id = STEPS[tab]!;
    const active = tab === state.tab;
    if (merged) {
      if (i > 0 && lines[lines.length - 1] !== "") lines.push("");
      if (active) anchor = lines.length;
      const step = steps[tab]!;
      const title = ` F${step.f}  ${step.title.toUpperCase()} `;
      const rule = "─".repeat(Math.max(0, Math.min(width, 72) - title.length - 4));
      lines.push(
        active
          ? `  ${ink("▸", theme.accentHi)}${ink(title, theme.bold, theme.accentHi)}${ink(rule, theme.border)}`
          : `  ${ink("·", theme.muted)}${ink(title, theme.muted)}${ink(rule, theme.border)}`,
      );
    }
    const view: State = active ? state : { ...state, tab, field: -1 };
    const focus = { line: -1 };
    const part = tabBody(view, id, width, bodyRows, {
      focus: active ? focus : undefined,
      evidence: i === station.tabs.length - 1,
    });
    if (active) focusLine = focus.line >= 0 ? lines.length + focus.line : lines.length;
    lines.push(...part);
  });
  return scrollToFocus(lines, focusLine, bodyRows, anchor);
}

export type RenderParts = { head: string[]; body: string[]; foot: string[]; rows: number };

export function render(state: State, dims?: { cols?: number; rows?: number }): string {
  const { head, body, foot, rows } = renderParts(state, dims);
  const out = [...head, ...body, ...foot];
  return `${theme.bg}${out.slice(0, rows).join("\n")}${theme.reset}`;
}

/** Monta cabeçalho, corpo e rodapé separados (o corpo já vem preenchido até a altura útil). */
export function renderParts(state: State, dims?: { cols?: number; rows?: number }): RenderParts {
  const cols = dims?.cols ?? process.stdout.columns ?? 100;
  const rows = dims?.rows ?? process.stdout.rows ?? 30;
  const width = Math.max(48, cols);
  const steps = getSteps();
  const current = steps[state.tab]!;
  const required = steps.filter(
    (s) =>
      s.id !== "app" &&
      s.id !== "resumos" &&
      s.id !== "agente" &&
      s.id !== "webhook" &&
      s.id !== "opcoes",
  );
  const armed = required.filter((s) => s.done).length;
  const live = state.running || state.spin || state.modelsLoading;

  const screen = screenOf(state.tab);
  const stationItems = STATIONS.map((st) => {
    const first = st.tabs[0]!;
    const last = st.tabs[st.tabs.length - 1]!;
    const title =
      st.id === "llm" ? t("station.llm") : st.id === "alvo" ? t("station.alvo") : steps[first]!.title;
    return {
      title,
      keys: first === last ? `F${first + 1}` : `F${first + 1}–F${last + 1}`,
      done: st.tabs.every((tab) => steps[tab]!.done),
    };
  });
  const railItems = SCREENS.map((sc) => {
    const r = SCREEN_TABS[sc];
    return {
      title: t(`screen.${sc}`),
      keys: r.first === r.last ? `F${r.first + 1}` : `F${r.first + 1}–F${r.last + 1}`,
      done: sc === "configurar" ? armed === required.length : undefined,
    };
  });
  const heading = stepHeading(
    current,
    current.id === "app" || current.id === "resumos" || current.id === "agente",
    width,
  );
  // O cabeçalho tem sempre 6 linhas, para o corpo das abas manter a mesma altura.
  const head: string[] =
    screen === "configurar"
      ? [
          wordmark(width, getLocale(), armed, required.length, state.tick, live, costChip()),
          tagline(width),
          screenRail(railItems, SCREENS.indexOf(screen), width),
          configRail(stationItems, stationIndexOf(state.tab), width),
          fill(ink("━".repeat(width), theme.border), width),
          heading,
        ]
      : [
          wordmark(width, getLocale(), armed, required.length, state.tick, live, costChip()),
          tagline(width),
          screenRail(railItems, SCREENS.indexOf(screen), width),
          fill(ink("━".repeat(width), theme.border), width),
          heading,
          fill("", width),
        ];

  const footerH = 2;
  const bodyRows = Math.max(8, rows - head.length - footerH);
  const body =
    current.id === "app"
      ? renderAppTab(state, width, bodyRows)
      : current.id === "resumos"
        ? renderResumosTab(state, width, bodyRows)
        : current.id === "agente"
          ? renderAgenteTab(state, width, bodyRows)
          : configBody(state, steps, width, bodyRows);
  const padded = [...body];
  while (padded.length < bodyRows) padded.push("");

  const help = state.confirmExit
    ? t("exit.confirm")
    : current.id === "app"
      ? t("help.app")
      : current.id === "resumos"
        ? state.reportView
          ? t("help.reportsView")
          : t("help.reports")
        : current.id === "agente"
          ? t("help.agente")
          : t("help.config");
  return {
    head,
    body: padded.slice(0, bodyRows).map((l) => fill(l, width)),
    foot: state.confirmExit ? footer(help, "", false, width) : footer(help, state.flash, state.flashErr, width),
    rows,
  };
}
