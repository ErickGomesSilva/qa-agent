import type { LlmModel, LlmProvider } from "../llm/types.ts";
import type { AuthKind, OrchestratorRun } from "../types.ts";
import type { RunTelemetry } from "../run-telemetry.ts";
import { config } from "../config.ts";
import { t } from "../i18n.ts";
import { loadSettings } from "../settings.ts";
import {
  applySavedSettings,
  currentCredentialsDraft,
  currentOptionsDraft,
  MISSION_STAGES,
  patchSettings,
  seedEvidenceFromDisk,
  stageUses,
  type AccessDraft,
  type CredsSource,
  type OptionsDraft,
  type StageToggle,
  type StepId,
} from "../setup.ts";
import type { RequirementSourceKind } from "../requirements/types.ts";
import type { EpicPreview } from "../requirements/mcp-adapter.ts";
import { inferRequirementSourceKind } from "../requirements/source.ts";
import type { WebhookProvider } from "../webhook.ts";
import { listAllReports, type ReportEntry } from "../coverage-list.ts";

const CREDS_TAB_FILE = [0, 1];
const CREDS_TAB_MANUAL_MULTI = [0, 1, 2, 3, 4, 5, 6];
const CREDS_TAB_MANUAL_SINGLE = [0, 1, 3, 4, 5, 6];

export const STEPS: StepId[] = [
  "chave",
  "modelo",
  "requisitos",
  "url",
  "credenciais",
  "webhook",
  "opcoes",
  "app",
  "resumos",
  "agente",
];

/** Telas da TUI. F1–F7 = Configurar, F8 = Missão, F9 = Resultados, F10 = Feed do agente. */
export const SCREENS = ["configurar", "missao", "resultados", "feed"] as const;
export type Screen = (typeof SCREENS)[number];

/** Primeira e última aba (índice 0-based em STEPS) de cada tela. */
export const SCREEN_TABS: Record<Screen, { first: number; last: number }> = {
  configurar: { first: 0, last: 6 },
  missao: { first: 7, last: 7 },
  resultados: { first: 8, last: 8 },
  feed: { first: 9, last: 9 },
};

/** Tela a que pertence a aba (`state.tab` continua sendo a fonte da verdade). */
export function screenOf(tab: number): Screen {
  for (const screen of SCREENS) {
    const r = SCREEN_TABS[screen];
    if (tab >= r.first && tab <= r.last) return screen;
  }
  return "configurar";
}

/**
 * Estações da tela Configurar. F1+F2 (chave e modelo) formam a estação LLM e
 * F4+F5 (URL e credenciais) formam a estação Alvo; as F-teclas continuam
 * levando à seção de cada uma.
 */
export const STATIONS = [
  { id: "llm", tabs: [0, 1] },
  { id: "requisitos", tabs: [2] },
  { id: "alvo", tabs: [3, 4] },
  { id: "webhook", tabs: [5] },
  { id: "opcoes", tabs: [6] },
] as const;
export type StationId = (typeof STATIONS)[number]["id"];

/** Índice da estação da aba em STATIONS, ou -1 fora da tela Configurar. */
export function stationIndexOf(tab: number): number {
  return STATIONS.findIndex((st) => (st.tabs as readonly number[]).includes(tab));
}

/** Campos da tela Missão (F8), percorridos com Tab quando a rodada está parada. */
export const MISSION_FIELDS = ["iniciar", "orcamento", "roteiro", "specs"] as const;
export type MissionField = (typeof MISSION_FIELDS)[number];
/** Gates de aprovação que a Missão liga e desliga (QA_APROVAR). */
export const MISSION_GATES = ["roteiro", "specs"] as const;

/** Lê o orçamento digitado: "" = sem teto; número > 0 (vírgula ou ponto); senão undefined (inválido). */
export function parseBudget(raw: string): string | undefined {
  const v = raw.trim().replace(",", ".");
  if (!v) return "";
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? String(n) : undefined;
}

/** Liga ou desliga um gate preservando os outros nomes que já estejam em QA_APROVAR. */
export function toggleGate(current: string[], gate: string): string[] {
  return current.includes(gate) ? current.filter((g) => g !== gate) : [...current, gate];
}

export const PROVIDERS: WebhookProvider[] = ["discord", "slack", "teams", "generic"];

export const CONSULT_VIEWS = ["relatorios", "matriz", "quarentena", "jornadas", "problemas"] as const;
export type ConsultView = (typeof CONSULT_VIEWS)[number];

export type State = {
  tab: number;
  field: number;
  draft: {
    provider: LlmProvider;
    llmBaseUrl: string;
    chave: string;
    reqSourceKind: RequirementSourceKind;
    requisitos: string;
    gitToken: string;
    mcpServer: string;
    mcpProjectId: string;
    mcpProjectName: string;
    url: string;
    authKind: AuthKind;
    login: string;
    senha: string;
    accessCount: number;
    accessIndex: number;
    accesses: AccessDraft[];
    credsSource: CredsSource;
    credentialsFile: string;
    webhook: string;
    webhookProvider: WebhookProvider;
    autoResume: boolean;
    k6Enabled: boolean;
    continueOnProduto: boolean;
    retestQuarantine: boolean;
    massaEnabled: boolean;
    tourEnabled: boolean;
    headed: boolean;
    runAll: boolean;
    grep: string;
    /** Rascunho do orçamento (QA_BUDGET_USD) na tela Missão; vazio = sem teto. */
    budget: string;
  };
  models: LlmModel[];
  modelIndex: number;
  modelsLoading: boolean;
  regenerate: boolean;
  missionStage: (typeof MISSION_STAGES)[number];
  running: boolean;
  spin: boolean;
  tick: number;
  log: string[];
  lastRun?: OrchestratorRun;
  flash: string;
  flashErr: boolean;
  /** Esc com a rodada parada pede confirmação antes de sair. */
  confirmExit: boolean;
  reports: ReportEntry[];
  reportIndex: number;
  consultView: ConsultView;
  consultIndex: number;
  reportView?: { path: string; lines: string[]; scroll: number };
  runStartedAt?: number;
  runTelemetry: RunTelemetry;
  agentScroll: number;
  agentFollow: boolean;
  mcpProjects: { id: string; name: string }[];
  mcpProjectIndex: number;
  mcpLoading: boolean;
  mcpEpicos: EpicPreview[];
  mcpTotals?: { fetched: number; considered: number; dropped: number };
  mcpValidated: boolean;
};

export function credsTabOrder(state: State): number[] {
  if (state.draft.credsSource === "file") return CREDS_TAB_FILE;
  return state.draft.accessCount > 1 ? CREDS_TAB_MANUAL_MULTI : CREDS_TAB_MANUAL_SINGLE;
}

export function ensureAccessDrafts(state: State): void {
  while (state.draft.accesses.length < state.draft.accessCount) {
    state.draft.accesses.push({ label: "", authKind: "email", login: "", senha: "" });
  }
  state.draft.accesses = state.draft.accesses.slice(0, state.draft.accessCount);
  if (state.draft.accessIndex >= state.draft.accessCount) {
    state.draft.accessIndex = Math.max(0, state.draft.accessCount - 1);
  }
}

export function currentAccess(state: State): AccessDraft {
  ensureAccessDrafts(state);
  return state.draft.accesses[state.draft.accessIndex]!;
}

export function cycleCredsField(state: State, dir: number): void {
  const order = credsTabOrder(state);
  const i = Math.max(0, order.indexOf(state.field));
  state.field = order[(i + dir + order.length) % order.length] ?? 0;
}

export function setAccessCount(state: State, count: number): void {
  state.draft.accessCount = Math.min(10, Math.max(1, count));
  ensureAccessDrafts(state);
}

export function chaveFieldCount(state: State): number {
  return state.draft.provider === "cursor" ? 2 : 3;
}

export function reqsFieldCount(): number {
  return 3;
}

export function webhookFieldCount(): number {
  return 2;
}

export function opcoesFieldCount(): number {
  return 11;
}

export function seedState(): State {
  applySavedSettings();
  seedEvidenceFromDisk();
  const s = loadSettings();
  const credDraft = currentCredentialsDraft();
  const first = credDraft.accesses[0];
  const opt = currentOptionsDraft();
  const webhookProvider =
    s.webhookProvider ?? (config.webhookUrl ? config.webhookProvider : "discord");
  return {
    tab: 0,
    field: 0,
    draft: {
      provider: (s.llmProvider ?? config.llmProvider ?? "cursor") as LlmProvider,
      llmBaseUrl: s.llmBaseUrl ?? config.llmBaseUrl ?? "https://api.openai.com/v1",
      chave: "",
      reqSourceKind: s.requirementSourceKind ?? inferRequirementSourceKind(s.requisitosPath),
      requisitos: s.requirementSourceKind === "mcp" ? "" : (s.requisitosPath ?? ""),
      gitToken: "",
      mcpServer: s.mcpRequirementSource?.server ?? "",
      mcpProjectId: s.mcpRequirementSource?.projectId ?? "",
      mcpProjectName: "",
      url: s.baseUrl ?? "",
      authKind: first?.authKind ?? "email",
      login: first?.login ?? "",
      senha: "",
      accessCount: credDraft.accessCount,
      accessIndex: credDraft.accessIndex,
      accesses: credDraft.accesses,
      credsSource: credDraft.credsSource,
      credentialsFile: credDraft.credentialsFile,
      webhook: "",
      webhookProvider,
      autoResume: opt.autoResume,
      k6Enabled: opt.k6Enabled,
      continueOnProduto: opt.continueOnProduto,
      retestQuarantine: opt.retestQuarantine,
      massaEnabled: opt.massaEnabled,
      tourEnabled: opt.tourEnabled,
      headed: opt.headed,
      runAll: opt.runAll,
      grep: opt.grep,
      budget: process.env.QA_BUDGET_USD ?? "",
    },
    models: [],
    modelIndex: 0,
    modelsLoading: false,
    regenerate: opt.regenerate,
    missionStage: opt.missionStage,
    running: false,
    spin: false,
    tick: 0,
    log: [],
    flash: "",
    flashErr: false,
    confirmExit: false,
    reports: listAllReports(),
    reportIndex: 0,
    consultView: "relatorios",
    consultIndex: 0,
    runTelemetry: { phase: "", detail: "" },
    agentScroll: 0,
    agentFollow: true,
    mcpProjects: [],
    mcpProjectIndex: 0,
    mcpLoading: false,
    mcpEpicos: [],
    mcpValidated: false,
  };
}

export function refreshReports(state: State): void {
  state.reports = listAllReports();
  state.reportIndex = Math.min(state.reportIndex, Math.max(0, state.reports.length - 1));
}

export function missionFlags(state: State): { toggle: StageToggle; on: boolean; label: string }[] {
  return [
    { toggle: "k6", on: state.draft.k6Enabled, label: "k6" },
    { toggle: "massa", on: state.draft.massaEnabled, label: "massa" },
    { toggle: "tour", on: state.draft.tourEnabled, label: "tour" },
    { toggle: "headed", on: state.draft.headed, label: "headed" },
    { toggle: "continueOnProduto", on: state.draft.continueOnProduto, label: "PRODUTO" },
    { toggle: "retest", on: state.draft.retestQuarantine, label: "★" },
    { toggle: "autoResume", on: state.draft.autoResume, label: "resume" },
  ];
}

export function effectiveOptionsLine(state: State): string {
  const yn = (on: boolean) => (on ? t("common.yes") : t("common.no"));
  const parts = missionFlags(state)
    .filter((f) => stageUses(state.missionStage, f.toggle))
    .map((f) => `${f.label}=${yn(f.on)}`);
  if (stageUses(state.missionStage, "grep")) {
    const g = state.draft.grep.trim();
    parts.push(`grep=${g && g !== "-" ? g : t("opcoes.allTests")}`);
  }
  return parts.join("  ");
}

export function skippedOptionLabels(state: State): string[] {
  const skipped = missionFlags(state)
    .filter((f) => !stageUses(state.missionStage, f.toggle) && f.on)
    .map((f) => f.label);
  if (state.regenerate && !stageUses(state.missionStage, "regenerate")) skipped.unshift(t("opcoes.regen"));
  return skipped;
}

export function rememberMission(state: State): void {
  patchSettings({ missionStage: state.missionStage, regenerate: state.regenerate });
}

/** Visão 1: coberturas, k6 e resumo de interrupção fatal. */
export function listRelatoriosReports(reports: ReportEntry[]): ReportEntry[] {
  return reports.filter(
    (r) =>
      r.kind === "cobertura" ||
      r.kind === "k6" ||
      r.kind === "falha-fatal" ||
      r.kind === "continuar" ||
      r.kind === "retomar" ||
      r.kind === "aviso-ambiente",
  );
}

export function consultMdPath(view: ConsultView, reports: ReportEntry[]): string | undefined {
  if (view === "relatorios") return listRelatoriosReports(reports)[0]?.mdPath;
  const kind =
    view === "matriz"
      ? "matriz"
      : view === "quarentena"
        ? "quarentena"
        : view === "jornadas"
          ? "jornada"
          : "problemas";
  return reports.find((r) => r.kind === kind)?.mdPath;
}

export function draftAsOptions(state: State): OptionsDraft {
  return {
    runAll: state.draft.runAll,
    autoResume: state.draft.autoResume,
    k6Enabled: state.draft.k6Enabled,
    continueOnProduto: state.draft.continueOnProduto,
    retestQuarantine: state.draft.retestQuarantine,
    massaEnabled: state.draft.massaEnabled,
    tourEnabled: state.draft.tourEnabled,
    headed: state.draft.headed,
    grep: state.draft.grep,
    missionStage: state.missionStage,
    regenerate: state.regenerate,
  };
}

export function applyOptionsToDraft(state: State, opts: OptionsDraft): void {
  state.draft.runAll = opts.runAll;
  state.draft.autoResume = opts.autoResume;
  state.draft.k6Enabled = opts.k6Enabled;
  state.draft.continueOnProduto = opts.continueOnProduto;
  state.draft.retestQuarantine = opts.retestQuarantine;
  state.draft.massaEnabled = opts.massaEnabled;
  state.draft.tourEnabled = opts.tourEnabled;
  state.draft.headed = opts.headed;
  state.draft.grep = opts.grep;
}

export function activeDraft(state: State): { get: () => string; set: (v: string) => void } | undefined {
  const id = STEPS[state.tab];
  if (id === "chave") {
    if (state.draft.provider === "cursor") {
      if (state.field === 1) return { get: () => state.draft.chave, set: (v) => { state.draft.chave = v; } };
      return undefined;
    }
    if (state.field === 1)
      return { get: () => state.draft.llmBaseUrl, set: (v) => { state.draft.llmBaseUrl = v; } };
    if (state.field === 2)
      return { get: () => state.draft.chave, set: (v) => { state.draft.chave = v; } };
    return undefined;
  }
  if (id === "requisitos") {
    if (state.draft.reqSourceKind === "mcp") {
      if (state.field === 1) return { get: () => state.draft.mcpServer, set: (v) => { state.draft.mcpServer = v; } };
      return undefined;
    }
    if (state.field === 2) {
      return { get: () => state.draft.gitToken, set: (v) => { state.draft.gitToken = v; } };
    }
    if (state.field === 1) {
      return { get: () => state.draft.requisitos, set: (v) => { state.draft.requisitos = v; } };
    }
    return undefined;
  }
  if (id === "app" && !state.running && MISSION_FIELDS[state.field] === "orcamento") {
    return {
      get: () => state.draft.budget,
      set: (v) => {
        // Só aceita o que pode formar um valor em dólar.
        if (/^[0-9.,]*$/.test(v)) state.draft.budget = v;
      },
    };
  }
  if (id === "url") return { get: () => state.draft.url, set: (v) => { state.draft.url = v; } };
  if (id === "webhook") {
    if (state.field === 1) return { get: () => state.draft.webhook, set: (v) => { state.draft.webhook = v; } };
    return undefined;
  }
  if (id === "opcoes") {
    if (state.field === 10) return { get: () => state.draft.grep, set: (v) => { state.draft.grep = v; } };
    return undefined;
  }
  if (id === "credenciais") {
    if (state.draft.credsSource === "file" && state.field === 1) {
      return {
        get: () => state.draft.credentialsFile,
        set: (v) => {
          state.draft.credentialsFile = v;
        },
      };
    }
    if (state.draft.credsSource === "manual") {
      const access = currentAccess(state);
      if (state.field === 6) return { get: () => access.senha, set: (v) => { access.senha = v; } };
      if (state.field === 5) return { get: () => access.login, set: (v) => { access.login = v; } };
      if (state.field === 4) return { get: () => access.label, set: (v) => { access.label = v; } };
    }
    return undefined;
  }
  return undefined;
}

export function typeChar(state: State, ch: string): void {
  const d = activeDraft(state);
  if (!d) return;
  d.set(d.get() + ch);
}

export function backspace(state: State): void {
  const d = activeDraft(state);
  if (!d) return;
  d.set(d.get().slice(0, -1));
}
