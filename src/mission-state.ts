import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scriptsDir } from "./workspace.ts";

/**
 * Estado único da missão (scripts/falhas/ESTADO.json).
 *
 * - `phases`: checkpoints da rodada atual, em ordem (pendente → rodando → concluída).
 * - `units`: unidades de trabalho que sobrevivem entre rodadas (um sub-agente por US,
 *   uma correção por caso...). Unidade concluída com o mesmo hash de entrada não roda de novo:
 *   é isso que deixa retomar sem pagar duas vezes.
 * - `gates`: pontos de aprovação (roteiro, specs) presos ao hash do que foi aprovado.
 */
export type PhaseStatus = "pendente" | "rodando" | "concluida" | "pulada" | "falhou" | "pausada";
export type UnitStatus = "pendente" | "rodando" | "concluida" | "parcial" | "falhou";

export type MissionPhase = {
  id: string;
  label: string;
  status: PhaseStatus;
  startedAt?: string;
  endedAt?: string;
  note?: string;
};

export type MissionUnit = {
  id: string;
  kind: string;
  label: string;
  status: UnitStatus;
  inputHash?: string;
  attempts: number;
  resumo?: string;
  alterados?: string[];
  pendencias?: string[];
  costUsd?: number;
  updatedAt: string;
};

export type GateState = { status: "aguardando" | "aprovado"; hash: string; at: string };

export type MissionState = {
  version: 1;
  runId: string;
  mode: string;
  updatedAt: string;
  phases: MissionPhase[];
  units: Record<string, MissionUnit>;
  gates: Record<string, GateState>;
  /** Marca de quando um "Refazer" de geração começou (unidades anteriores não contam). */
  regenerateSince?: string;
  pausa?: { motivo: "usuario" | "orcamento" | "aprovacao"; fase: string; at: string; detalhe?: string };
};

/** Fases da missão completa, na ordem em que aparecem na tela. */
export const PHASES: Array<{ id: string; label: string }> = [
  { id: "requisitos", label: "Requisitos sincronizados" },
  { id: "mapa", label: "Mapa por perfil + roteiro" },
  { id: "geracao", label: "Geração de specs" },
  { id: "logica", label: "Regras de negócio" },
  { id: "jornada", label: "Jornada" },
  { id: "auditoria", label: "Auditoria de cobertura" },
  { id: "massa", label: "Massa de teste" },
  { id: "playwright", label: "Playwright + triagem" },
  { id: "relatorios", label: "Relatórios" },
];

let state: MissionState | undefined;
const listeners = new Set<() => void>();

export function missionStatePath(): string {
  return join(scriptsDir(), "falhas", "ESTADO.json");
}

function now(): string {
  return new Date().toISOString();
}

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

export function subscribeMissionState(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function hashInput(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function load(): MissionState | undefined {
  const path = missionStatePath();
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as MissionState;
    if (raw?.version !== 1) return undefined;
    raw.units ??= {};
    raw.gates ??= {};
    raw.phases ??= [];
    return raw;
  } catch {
    return undefined;
  }
}

function save(): void {
  if (!state) return;
  state.updatedAt = now();
  const path = missionStatePath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", "utf8");
  notify();
}

/** Estado atual (carrega do disco se preciso). */
export function missionState(): MissionState | undefined {
  if (!state) state = load();
  return state;
}

/** Começa uma rodada: novas fases, mesmas unidades e aprovações. */
export function beginMission(runId: string, mode: string, phaseIds?: string[]): MissionState {
  const prev = load();
  const ids = phaseIds ?? PHASES.map((p) => p.id);
  state = {
    version: 1,
    runId,
    mode,
    updatedAt: now(),
    phases: PHASES.filter((p) => ids.includes(p.id)).map((p) => ({ ...p, status: "pendente" as const })),
    units: prev?.units ?? {},
    gates: prev?.gates ?? {},
    regenerateSince: prev?.regenerateSince,
  };
  save();
  return state;
}

/** Só para testes. */
export function resetMissionStateForTests(): void {
  state = undefined;
}

function phase(id: string): MissionPhase | undefined {
  return missionState()?.phases.find((p) => p.id === id);
}

/** Checkpoint: fecha a fase que estava rodando e abre `id`. */
export function startPhase(id: string, note?: string): void {
  const s = missionState();
  if (!s) return;
  for (const p of s.phases) {
    if (p.status === "rodando" && p.id !== id) {
      p.status = "concluida";
      p.endedAt = now();
    }
  }
  let p = phase(id);
  if (!p) {
    const def = PHASES.find((d) => d.id === id);
    p = { id, label: def?.label ?? id, status: "pendente" };
    s.phases.push(p);
  }
  p.status = "rodando";
  p.startedAt = now();
  p.endedAt = undefined;
  if (note) p.note = note;
  save();
}

export function endPhase(id: string, status: PhaseStatus = "concluida", note?: string): void {
  const p = phase(id);
  if (!p) return;
  p.status = status;
  p.endedAt = now();
  if (note !== undefined) p.note = note;
  save();
}

/** Fecha a rodada: o que estava rodando vira `status`; pendentes viram "pulada" se a rodada terminou. */
export function finishMission(status: "concluida" | "falhou" | "pausada", pausa?: MissionState["pausa"]): void {
  const s = missionState();
  if (!s) return;
  for (const p of s.phases) {
    if (p.status === "rodando") {
      p.status = status === "concluida" ? "concluida" : status;
      p.endedAt = now();
    } else if (p.status === "pendente" && status === "concluida") {
      p.status = "pulada";
    }
  }
  s.pausa = pausa;
  save();
}

// ── unidades ────────────────────────────────────────────────────────────────

export function getUnit(id: string): MissionUnit | undefined {
  return missionState()?.units[id];
}

export function listUnits(kind?: string): MissionUnit[] {
  const all = Object.values(missionState()?.units ?? {});
  return kind ? all.filter((u) => u.kind === kind) : all;
}

/** Unidade concluída com o mesmo hash (e depois de um eventual "Refazer") pode ser pulada. */
export function unitIsDone(id: string, inputHash?: string): boolean {
  const u = getUnit(id);
  if (!u || u.status !== "concluida") return false;
  if (inputHash && u.inputHash !== inputHash) return false;
  const since = missionState()?.regenerateSince;
  if (since && u.kind === "gerador-us" && u.updatedAt < since) return false;
  return true;
}

export function upsertUnit(
  id: string,
  patch: Partial<Omit<MissionUnit, "id" | "updatedAt">> & { kind?: string; label?: string },
): MissionUnit {
  const s = missionState() ?? beginMission("avulso", "avulso", []);
  const prev = s.units[id];
  const unit: MissionUnit = {
    id,
    kind: patch.kind ?? prev?.kind ?? "unidade",
    label: patch.label ?? prev?.label ?? id,
    status: patch.status ?? prev?.status ?? "pendente",
    attempts: patch.attempts ?? prev?.attempts ?? 0,
    inputHash: patch.inputHash ?? prev?.inputHash,
    resumo: patch.resumo ?? prev?.resumo,
    alterados: patch.alterados ?? prev?.alterados,
    pendencias: patch.pendencias ?? prev?.pendencias,
    costUsd: patch.costUsd ?? prev?.costUsd,
    updatedAt: now(),
  };
  s.units[id] = unit;
  save();
  return unit;
}

export function markRegenerate(): void {
  const s = missionState();
  if (!s) return;
  s.regenerateSince = now();
  save();
}

export function clearRegenerate(): void {
  const s = missionState();
  if (!s || !s.regenerateSince) return;
  s.regenerateSince = undefined;
  save();
}

// ── aprovações ──────────────────────────────────────────────────────────────

/** Gates ligados em QA_APROVAR (ex.: "roteiro,specs"). */
export function gatesEnabled(): string[] {
  return (process.env.QA_APROVAR ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Decide o gate. Devolve "seguir" se aprovado para este hash (ou gate desligado),
 * "parar" se acabou de pedir aprovação. A próxima rodada com o mesmo hash conta como aprovação
 * (o usuário revisou e apertou Enter de novo).
 */
export function checkGate(name: string, hash: string): "seguir" | "parar" {
  if (!gatesEnabled().includes(name)) return "seguir";
  const s = missionState();
  if (!s) return "seguir";
  const g = s.gates[name];
  if (g && g.hash === hash && g.status === "aprovado") return "seguir";
  if (g && g.hash === hash && g.status === "aguardando") {
    s.gates[name] = { status: "aprovado", hash, at: now() };
    save();
    return "seguir";
  }
  s.gates[name] = { status: "aguardando", hash, at: now() };
  save();
  return "parar";
}
