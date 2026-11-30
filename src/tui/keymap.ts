import {
  cycleLlmProvider,
  defaultBaseUrl,
  llmProviderFromDigit,
  providerNeedsUrl,
} from "../llm/presets.ts";
import { isCancelRequested, requestCancel } from "../orchestrator.ts";
import { activeRun } from "../store.ts";
import { clearAgentTelemetry, getAgentTelemetry } from "../agent-telemetry.ts";
import { getLocale, t, type Locale } from "../i18n.ts";
import {
  applyRunAll,
  cycleMissionStage,
  MISSION_STAGES,
  saveLocale,
  stageUses,
  syncRunAllFlag,
} from "../setup.ts";
import type { RequirementSourceKind } from "../requirements/types.ts";
import { detectWebhookProvider } from "../webhook.ts";
import { loadImpedimentsReport } from "../impediments.ts";
import { loadQuarantine } from "../quarantine.ts";
import { loadTraceMatrix } from "../trace-matrix.ts";
import type { StepId } from "../setup.ts";
import { upsertEnv } from "../envfile.ts";
import { gatesEnabled } from "../mission-state.ts";
import type { Key } from "./keys.ts";
import {
  applyOptionsToDraft,
  backspace,
  chaveFieldCount,
  CONSULT_VIEWS,
  credsTabOrder,
  currentAccess,
  MISSION_FIELDS,
  parseBudget,
  toggleGate,
  cycleCredsField,
  draftAsOptions,
  listRelatoriosReports,
  opcoesFieldCount,
  PROVIDERS,
  refreshReports,
  rememberMission,
  reqsFieldCount,
  setAccessCount,
  STEPS,
  typeChar,
  webhookFieldCount,
  type State,
} from "./state.ts";

export type KeyHandlerContext = {
  exit: () => void;
  paint: (state: State, immediate?: boolean) => void;
  saveTab: (state: State) => Promise<void>;
  onEnterTab: (state: State) => Promise<void>;
  getRows?: () => number;
  /** Grava o idioma (padrão: `saveLocale`, que escreve em data/). Os testes trocam por um falso. */
  saveLocale?: (locale: Locale) => void;
  /** Grava chaves no .env (padrão: `upsertEnv`, que também aplica em process.env). Os testes trocam por um falso. */
  saveEnv?: (updates: Record<string, string>) => void;
};

/** Move o foco para a outra seção de uma estação fundida (F1↔F2, F4↔F5). */
async function enterSection(state: State, id: StepId, field: number, ctx: KeyHandlerContext): Promise<void> {
  state.tab = STEPS.indexOf(id);
  state.field = field;
  await ctx.onEnterTab(state);
}

export async function handleKey(state: State, key: Key, ctx: KeyHandlerContext): Promise<void> {
  const rows = () => ctx.getRows?.() ?? (process.stdout.rows || 30);

  if (key.type === "ctrl" && key.ch === "c") {
    ctx.exit();
    return;
  }
  if (state.confirmExit) {
    // Pergunta "sair?" aberta: só Enter/S/Y confirmam; qualquer outra tecla cancela e não vaza para a aba.
    state.confirmExit = false;
    const yes =
      key.type === "enter" || (key.type === "char" && ["s", "S", "y", "Y"].includes(key.ch));
    if (yes && !state.running) {
      ctx.exit();
      return;
    }
    ctx.paint(state);
    return;
  }
  if (key.type === "escape" && !state.running) {
    state.confirmExit = true;
    ctx.paint(state);
    return;
  }
  if (key.type === "f" && key.n === 12) {
    // F12 alterna o idioma em qualquer tela (antes era o primeiro campo da F7).
    const next: Locale = getLocale() === "pt-BR" ? "en-US" : "pt-BR";
    (ctx.saveLocale ?? saveLocale)(next);
    state.flash = t("opcoes.localeSaved", { locale: next });
    state.flashErr = false;
    ctx.paint(state);
    return;
  }
  if (state.running && (key.type === "escape" || (key.type === "char" && (key.ch === "p" || key.ch === "P")))) {
    const run = activeRun();
    if (run && requestCancel(run.id)) {
      state.log.push(t("app.pauseRequested"));
      state.flash = t("app.pauseRequested");
      state.flashErr = false;
    } else if (run && isCancelRequested(run.id)) {
      state.flash = t("app.pausePending");
      state.flashErr = false;
    } else {
      state.flash = t("app.pauseNoRun");
      state.flashErr = true;
    }
    ctx.paint(state);
    return;
  }
  if (key.type === "f" && key.n >= 1 && key.n <= 10) {
    state.tab = key.n - 1;
    state.field = 0;
    state.flash = "";
    await ctx.onEnterTab(state);
    ctx.paint(state);
    return;
  }
  if (state.running && STEPS[state.tab] === "app" && key.type !== "f") {
    ctx.paint(state);
    return;
  }

  const id = STEPS[state.tab];

  if (id === "app") {
    // Rodada parada (a rodando já saiu acima): Tab percorre Iniciar → Orçamento → aprovações.
    const field = MISSION_FIELDS[state.field] ?? "iniciar";
    const saveEnv = ctx.saveEnv ?? upsertEnv;
    if (key.type === "tab") {
      const n = MISSION_FIELDS.length;
      state.field = (state.field + (key.shift ? -1 : 1) + n) % n;
      ctx.paint(state);
      return;
    }
    if (field === "orcamento" && key.type === "enter") {
      const value = parseBudget(state.draft.budget);
      if (value === undefined) {
        state.flash = t("missao.budgetInvalid");
        state.flashErr = true;
      } else {
        saveEnv({ QA_BUDGET_USD: value });
        state.draft.budget = value;
        state.flash = value ? t("missao.budgetSaved", { value }) : t("missao.budgetCleared");
        state.flashErr = false;
      }
      ctx.paint(state);
      return;
    }
    if ((field === "roteiro" || field === "specs") && (key.type === "enter" || (key.type === "char" && key.ch === " "))) {
      const next = toggleGate(gatesEnabled(), field);
      saveEnv({ QA_APROVAR: next.join(",") });
      state.flash = t(next.includes(field) ? "missao.gateOn" : "missao.gateOff", { gate: field });
      state.flashErr = false;
      ctx.paint(state);
      return;
    }
  }

  if (id === "agente") {
    const snap = getAgentTelemetry();
    const viewRows = Math.max(4, rows() - 14);
    if (key.type === "up" || key.type === "down" || key.type === "pageup" || key.type === "pagedown") {
      state.agentFollow = false;
      const step = key.type === "pageup" || key.type === "pagedown" ? viewRows : 1;
      const dir = key.type === "down" || key.type === "pagedown" ? step : -step;
      const maxScroll = Math.max(0, snap.events.length - viewRows);
      state.agentScroll = Math.max(0, Math.min(maxScroll, state.agentScroll + dir));
      ctx.paint(state);
      return;
    }
    if (key.type === "home") {
      state.agentFollow = false;
      state.agentScroll = 0;
      ctx.paint(state);
      return;
    }
    if (key.type === "end") {
      state.agentFollow = true;
      state.agentScroll = Math.max(0, snap.events.length - viewRows);
      ctx.paint(state);
      return;
    }
    if (key.type === "char" && (key.ch === "c" || key.ch === "C")) {
      clearAgentTelemetry();
      state.agentScroll = 0;
      state.agentFollow = true;
      state.flash = t("agente.cleared");
      state.flashErr = false;
      ctx.paint(state);
      return;
    }
    ctx.paint(state);
    return;
  }

  if (key.type === "tab") {
    const dir = key.shift ? -1 : 1;
    // Estações fundidas: ao passar do último campo de uma seção, o Tab entra na outra.
    if (id === "chave") {
      const n = chaveFieldCount(state);
      const next = state.field + dir;
      if (next >= 0 && next < n) state.field = next;
      else await enterSection(state, "modelo", 0, ctx);
    } else if (id === "modelo") {
      await enterSection(state, "chave", dir > 0 ? 0 : chaveFieldCount(state) - 1, ctx);
    } else if (id === "url") {
      const order = credsTabOrder(state);
      await enterSection(state, "credenciais", dir > 0 ? order[0]! : order[order.length - 1]!, ctx);
    } else if (id === "credenciais") {
      const order = credsTabOrder(state);
      const i = Math.max(0, order.indexOf(state.field)) + dir;
      if (i >= 0 && i < order.length) cycleCredsField(state, dir);
      else await enterSection(state, "url", 0, ctx);
    } else if (id === "requisitos") {
      state.field = (state.field + dir + reqsFieldCount()) % reqsFieldCount();
    } else if (id === "webhook") {
      state.field = (state.field + dir + webhookFieldCount()) % webhookFieldCount();
    } else if (id === "opcoes") {
      state.field = (state.field + dir + opcoesFieldCount()) % opcoesFieldCount();
    }
    ctx.paint(state);
    return;
  }

  if (
    id === "chave" &&
    state.field === 0 &&
    (key.type === "left" ||
      key.type === "right" ||
      (key.type === "char" && llmProviderFromDigit(key.ch)))
  ) {
    if (key.type === "char") {
      state.draft.provider = llmProviderFromDigit(key.ch) ?? state.draft.provider;
    } else {
      state.draft.provider = cycleLlmProvider(state.draft.provider, key.type === "right" ? 1 : -1);
    }
    if (!providerNeedsUrl(state.draft.provider) || !state.draft.llmBaseUrl.trim()) {
      state.draft.llmBaseUrl = defaultBaseUrl(state.draft.provider);
    }
    if (state.field >= chaveFieldCount(state)) state.field = 0;
    state.models = [];
    ctx.paint(state);
    return;
  }


  if (
    id === "requisitos" &&
    state.field === 0 &&
    (key.type === "left" ||
      key.type === "right" ||
      (key.type === "char" && ["1", "2", "3"].includes(key.ch)))
  ) {
    const order: RequirementSourceKind[] = ["local", "git", "mcp"];
    if (key.type === "char") {
      state.draft.reqSourceKind = order[Number(key.ch) - 1] ?? "local";
    } else {
      const i = order.indexOf(state.draft.reqSourceKind);
      state.draft.reqSourceKind = order[(i + (key.type === "right" ? 1 : -1) + order.length) % order.length]!;
    }
    state.mcpProjects = [];
    state.mcpEpicos = [];
    state.mcpValidated = false;
    state.field = 1;
    ctx.paint(state);
    return;
  }

  if (
    id === "requisitos" &&
    state.draft.reqSourceKind === "mcp" &&
    state.mcpProjects.length > 0 &&
    !state.mcpValidated &&
    (key.type === "up" || key.type === "down")
  ) {
    const dir = key.type === "up" ? -1 : 1;
    state.mcpProjectIndex = Math.max(0, Math.min(state.mcpProjects.length - 1, state.mcpProjectIndex + dir));
    ctx.paint(state);
    return;
  }

  if (
    id === "requisitos" &&
    state.draft.reqSourceKind === "mcp" &&
    state.mcpValidated &&
    key.type === "char" &&
    (key.ch === "r" || key.ch === "R")
  ) {
    state.mcpProjects = [];
    state.mcpEpicos = [];
    state.mcpValidated = false;
    state.mcpTotals = undefined;
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.field === 0 &&
    (key.type === "left" || key.type === "right" || (key.type === "char" && (key.ch === "1" || key.ch === "2")))
  ) {
    if (key.type === "char") state.draft.credsSource = key.ch === "2" ? "file" : "manual";
    else state.draft.credsSource = state.draft.credsSource === "manual" ? "file" : "manual";
    state.field = 1;
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.draft.credsSource === "manual" &&
    state.field === 1 &&
    (key.type === "left" || key.type === "right")
  ) {
    setAccessCount(state, state.draft.accessCount + (key.type === "right" ? 1 : -1));
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.draft.credsSource === "manual" &&
    state.field === 1 &&
    key.type === "char" &&
    key.ch >= "1" &&
    key.ch <= "9"
  ) {
    setAccessCount(state, Number(key.ch));
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.draft.credsSource === "manual" &&
    state.field === 1 &&
    key.type === "char" &&
    key.ch === "0"
  ) {
    setAccessCount(state, 10);
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.draft.credsSource === "manual" &&
    state.field === 2 &&
    state.draft.accessCount > 1 &&
    (key.type === "left" || key.type === "right")
  ) {
    const dir = key.type === "right" ? 1 : -1;
    state.draft.accessIndex =
      (state.draft.accessIndex + dir + state.draft.accessCount) % state.draft.accessCount;
    ctx.paint(state);
    return;
  }

  if (
    id === "credenciais" &&
    state.draft.credsSource === "manual" &&
    state.field === 3 &&
    (key.type === "left" || key.type === "right" || (key.type === "char" && (key.ch === "1" || key.ch === "2")))
  ) {
    const access = currentAccess(state);
    if (key.type === "char") access.authKind = key.ch === "2" ? "cpf" : "email";
    else access.authKind = access.authKind === "email" ? "cpf" : "email";
    ctx.paint(state);
    return;
  }

  if (
    id === "webhook" &&
    state.field === 0 &&
    (key.type === "left" ||
      key.type === "right" ||
      (key.type === "char" && ["1", "2", "3", "4"].includes(key.ch)))
  ) {
    if (key.type === "char") {
      const idx = Number(key.ch) - 1;
      state.draft.webhookProvider = PROVIDERS[idx] ?? state.draft.webhookProvider;
    } else {
      const i = PROVIDERS.indexOf(state.draft.webhookProvider);
      const next = key.type === "right" ? (i + 1) % PROVIDERS.length : (i - 1 + PROVIDERS.length) % PROVIDERS.length;
      state.draft.webhookProvider = PROVIDERS[next]!;
    }
    if (state.draft.webhook.trim()) {
      const detected = detectWebhookProvider(state.draft.webhook);
      if (detected !== "generic" || state.draft.webhookProvider === "generic") {
        state.draft.webhookProvider = detected !== "generic" ? detected : state.draft.webhookProvider;
      }
    }
    ctx.paint(state);
    return;
  }

  if (
    id === "modelo" &&
    (key.type === "up" ||
      key.type === "down" ||
      key.type === "pageup" ||
      key.type === "pagedown" ||
      key.type === "home" ||
      key.type === "end")
  ) {
    if (state.models.length) {
      const page = Math.max(5, Math.floor((rows() - 16) * 0.75));
      let next = state.modelIndex;
      if (key.type === "up") next -= 1;
      else if (key.type === "down") next += 1;
      else if (key.type === "pageup") next -= page;
      else if (key.type === "pagedown") next += page;
      else if (key.type === "home") next = 0;
      else if (key.type === "end") next = state.models.length - 1;
      state.modelIndex = Math.max(0, Math.min(state.models.length - 1, next));
    }
    ctx.paint(state);
    return;
  }


  if (
    id === "opcoes" &&
    state.field === 0 &&
    (key.type === "left" || key.type === "right" || (key.type === "char" && "1234".includes(key.ch)))
  ) {
    if (key.type === "char") state.missionStage = MISSION_STAGES[Number(key.ch) - 1]!;
    else state.missionStage = cycleMissionStage(state.missionStage, key.type === "right" ? 1 : -1);
    rememberMission(state);
    ctx.paint(state);
    return;
  }

  if (id === "opcoes" && key.type === "char" && key.ch === " ") {
    if (state.field === 1) {
      if (!stageUses(state.missionStage, "regenerate")) {
        state.flash = t("opcoes.regenIgnored");
        state.flashErr = false;
        ctx.paint(state);
        return;
      }
      state.regenerate = !state.regenerate;
      rememberMission(state);
      ctx.paint(state);
      return;
    }
    const opts = draftAsOptions(state);
    if (state.field === 2) applyRunAll(opts, !opts.runAll);
    else if (state.field === 3) opts.autoResume = !opts.autoResume;
    else if (state.field === 4) {
      opts.k6Enabled = !opts.k6Enabled;
      syncRunAllFlag(opts);
    } else if (state.field === 5) {
      opts.massaEnabled = !opts.massaEnabled;
      syncRunAllFlag(opts);
    } else if (state.field === 6) {
      opts.tourEnabled = !opts.tourEnabled;
      syncRunAllFlag(opts);
    } else if (state.field === 7) {
      opts.headed = !opts.headed;
      syncRunAllFlag(opts);
    } else if (state.field === 8) {
      opts.continueOnProduto = !opts.continueOnProduto;
    } else if (state.field === 9) {
      opts.retestQuarantine = !opts.retestQuarantine;
    }
    applyOptionsToDraft(state, opts);
    ctx.paint(state);
    return;
  }

  if (id === "resumos") {
    if (key.type === "enter") {
      await ctx.saveTab(state);
      ctx.paint(state);
      return;
    }
    if (state.reportView) {
      if (key.type === "up" || key.type === "down") {
        const maxStep = Math.max(1, Math.floor(rows() / 2));
        const dir = key.type === "down" ? maxStep : -maxStep;
        const maxScroll = Math.max(0, state.reportView.lines.length - maxStep);
        state.reportView.scroll = Math.max(0, Math.min(maxScroll, state.reportView.scroll + dir));
        ctx.paint(state);
        return;
      }
      if (key.type === "char" && (key.ch === "q" || key.ch === "Q")) {
        state.reportView = undefined;
        state.flash = t("reports.viewClosed");
        ctx.paint(state);
        return;
      }
    } else {
      if (
        key.type === "left" ||
        key.type === "right" ||
        (key.type === "char" && ["1", "2", "3", "4", "5"].includes(key.ch))
      ) {
        let i = CONSULT_VIEWS.indexOf(state.consultView);
        if (key.type === "char") i = Number(key.ch) - 1;
        else i = key.type === "right" ? (i + 1) % CONSULT_VIEWS.length : (i - 1 + CONSULT_VIEWS.length) % CONSULT_VIEWS.length;
        state.consultView = CONSULT_VIEWS[i] ?? "relatorios";
        state.consultIndex = 0;
        state.reportIndex = 0;
        ctx.paint(state);
        return;
      }
      if (key.type === "up" || key.type === "down") {
        const dir = key.type === "down" ? 1 : -1;
        if (state.consultView === "matriz") {
          const n = loadTraceMatrix()?.rows.length ?? 0;
          if (n) state.consultIndex = (state.consultIndex + dir + n) % n;
        } else if (state.consultView === "quarentena") {
          const n = loadQuarantine().cases.length;
          if (n) state.consultIndex = (state.consultIndex + dir + n) % n;
        } else if (state.consultView === "problemas") {
          const n = loadImpedimentsReport()?.itens.length ?? 0;
          if (n) state.consultIndex = (state.consultIndex + dir + n) % n;
        } else {
          const list = listRelatoriosReports(state.reports);
          if (list.length) state.reportIndex = (state.reportIndex + dir + list.length) % list.length;
        }
        ctx.paint(state);
        return;
      }
      if (key.type === "char" && (key.ch === "r" || key.ch === "R")) {
        refreshReports(state);
        state.flash = t("reports.refreshed", { n: state.reports.length });
        state.flashErr = false;
        ctx.paint(state);
        return;
      }
    }
    ctx.paint(state);
    return;
  }

  if (key.type === "enter") {
    await ctx.saveTab(state);
    ctx.paint(state);
    return;
  }

  if (key.type === "backspace") {
    backspace(state);
    ctx.paint(state);
    return;
  }

  if (key.type === "char") {
    typeChar(state, key.ch);
    ctx.paint(state);
  }
}
