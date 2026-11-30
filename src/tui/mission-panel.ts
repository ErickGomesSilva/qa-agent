import { formatTotals, formatUsd, usageSnapshot, type UsageSnapshot } from "../llm/usage.ts";
import { missionState, type MissionPhase, type MissionState, type MissionUnit } from "../mission-state.ts";
import { gauge, ink, spinnerFrame, theme } from "./theme.ts";

/**
 * Painel da Missão (F8): checkpoints da rodada, custo e sub-agentes.
 * Função pura sobre o estado → linhas, para ficar testável e barata de repintar.
 */

function elapsed(from?: string, to?: string): string {
  if (!from) return "";
  const ms = (to ? Date.parse(to) : Date.now()) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function phaseIcon(p: MissionPhase, tick: number): string {
  switch (p.status) {
    case "concluida":
      return ink("✓", theme.ok);
    case "rodando":
      return ink(spinnerFrame(tick), theme.info);
    case "pausada":
      return ink("⏸", theme.warn);
    case "falhou":
      return ink("✖", theme.err);
    case "pulada":
      return ink("–", theme.muted);
    default:
      return ink("○", theme.muted);
  }
}

function unitIcon(u: MissionUnit, tick: number): string {
  switch (u.status) {
    case "concluida":
      return ink("✓", theme.ok);
    case "rodando":
      return ink(spinnerFrame(tick), theme.info);
    case "parcial":
      return ink("◐", theme.warn);
    case "falhou":
      return ink("✖", theme.err);
    default:
      return ink("○", theme.muted);
  }
}

function clip(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(1, width - 1))}…` : text;
}

const PAUSE_TEXT: Record<string, string> = {
  usuario: "pausada por você (P/Esc) — Enter retoma do checkpoint",
  orcamento: "pausada: orçamento QA_BUDGET_USD atingido — suba o orçamento na F8 (Tab) e dê Enter",
  aprovacao: "aguardando sua aprovação — revise e dê Enter para seguir",
};

export function missionPanelLines(opts: {
  width: number;
  tick: number;
  state?: MissionState;
  usage?: UsageSnapshot;
  maxUnits?: number;
}): string[] {
  const s = opts.state ?? missionState();
  const usage = opts.usage ?? usageSnapshot();
  const w = Math.max(20, opts.width);
  const lines: string[] = [];

  if (!s || !s.phases.length) {
    lines.push(ink("Nenhuma rodada ainda. Enter inicia a etapa escolhida na F7.", theme.muted));
    return lines;
  }

  lines.push(ink("CHECKPOINTS", theme.accentHi, theme.bold));
  for (const p of s.phases) {
    const cost = usage.byPhase[p.id];
    const right = [elapsed(p.startedAt, p.endedAt), cost?.calls ? formatUsd(cost.costUsd) : ""]
      .filter(Boolean)
      .join(" · ");
    const color = p.status === "rodando" ? theme.fg : p.status === "pendente" || p.status === "pulada" ? theme.muted : theme.fg;
    const label = clip(p.label, Math.max(10, w - 4 - right.length - 2));
    lines.push(`${phaseIcon(p, opts.tick)} ${ink(label, color)}${right ? `  ${ink(right, theme.muted)}` : ""}`);
  }
  if (s.pausa) {
    lines.push(ink(`⏸ ${PAUSE_TEXT[s.pausa.motivo] ?? s.pausa.motivo}`, theme.warn));
  }

  lines.push("");
  lines.push(ink("CUSTO (estimado)", theme.accentHi, theme.bold));
  lines.push(ink(clip(formatTotals(usage.total), w), usage.total.calls ? theme.fg : theme.muted));
  if (usage.budgetUsd !== undefined) {
    const pct = Math.min(1, usage.total.costUsd / usage.budgetUsd);
    const color = pct >= 1 ? theme.err : pct >= 0.8 ? theme.warn : theme.ok;
    lines.push(
      `${gauge(Math.round(pct * 20), 20, 14)} ${ink(`${formatUsd(usage.total.costUsd)} de ${formatUsd(usage.budgetUsd)}`, color)}`,
    );
  }
  if (usage.total.unmetered) lines.push(ink("Cursor não informa tokens: o total não inclui essas chamadas.", theme.muted));

  const units = Object.values(s.units)
    .filter((u) => u.updatedAt >= (s.phases[0]?.startedAt ?? ""))
    .sort((a, b) => (a.status === "rodando" ? -1 : b.status === "rodando" ? 1 : b.updatedAt.localeCompare(a.updatedAt)));
  if (units.length) {
    const max = opts.maxUnits ?? 8;
    const running = units.filter((u) => u.status === "rodando").length;
    const done = units.filter((u) => u.status === "concluida").length;
    lines.push("");
    lines.push(
      `${ink("SUB-AGENTES", theme.accentHi, theme.bold)} ${ink(`${running} rodando · ${done}/${units.length} concluídos`, theme.muted)}`,
    );
    for (const u of units.slice(0, max)) {
      const cost = usage.byUnit[u.id]?.costUsd;
      const right = cost ? formatUsd(cost) : "";
      const label = clip(u.label, Math.max(10, w - 4 - right.length - 2));
      lines.push(`${unitIcon(u, opts.tick)} ${ink(label, theme.fg)}${right ? `  ${ink(right, theme.muted)}` : ""}`);
      if (u.status !== "concluida" && u.status !== "rodando" && u.resumo) {
        lines.push(ink(`   ${clip(u.resumo, w - 3)}`, theme.muted));
      }
    }
    if (units.length > max) lines.push(ink(`… +${units.length - max} (detalhe em scripts/falhas/ESTADO.json)`, theme.muted));
  }
  return lines;
}

/** Linha curta para o cabeçalho: "US$ 0.42 · 3 sub-agentes". */
export function costChip(usage = usageSnapshot()): string {
  if (!usage.total.calls) return "";
  const budget = usage.budgetUsd !== undefined ? `/${formatUsd(usage.budgetUsd).replace("US$ ", "")}` : "";
  return `${formatUsd(usage.total.costUsd)}${budget}`;
}
