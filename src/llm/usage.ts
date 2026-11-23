import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { estimateCost, type TokenUsage } from "./pricing.ts";

/**
 * Livro-caixa de tokens/custo da rodada. Cada chamada ao LLM registra aqui,
 * agrupada por fase (geração, triagem, massa...) e por sub-agente.
 */
export type UsageEntry = TokenUsage & {
  at: number;
  phase: string;
  role: string;
  model: string;
  provider: string;
  /** Sub-agente / unidade de trabalho que gastou (ex.: gerador:US_LOGIN_001). */
  unit?: string;
  costUsd?: number;
};

export type UsageTotals = TokenUsage & {
  calls: number;
  costUsd: number;
  /** true se alguma chamada não tinha preço conhecido (custo subestimado). */
  partialCost: boolean;
  /** true se algum provedor não informou tokens (Cursor). */
  unmetered: boolean;
};

export type UsageSnapshot = {
  total: UsageTotals;
  byPhase: Record<string, UsageTotals>;
  byUnit: Record<string, UsageTotals>;
  budgetUsd?: number;
};

let entries: UsageEntry[] = [];
let unmeteredCalls = 0;
let currentPhase = "geral";
const listeners = new Set<() => void>();

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, costUsd: 0, partialCost: false, unmetered: false };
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

export function subscribeUsage(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function setUsagePhase(phase: string): void {
  currentPhase = phase || "geral";
}

export function usagePhase(): string {
  return currentPhase;
}

export function resetUsage(): void {
  entries = [];
  unmeteredCalls = 0;
  currentPhase = "geral";
  notify();
}

export function recordUsage(e: Omit<UsageEntry, "at" | "costUsd" | "phase"> & { phase?: string }): UsageEntry {
  const entry: UsageEntry = {
    ...e,
    phase: e.phase || currentPhase,
    at: Date.now(),
    costUsd: estimateCost(e.model, e),
  };
  entries.push(entry);
  notify();
  return entry;
}

/** Provedor que não informa tokens (ex.: Cursor SDK). */
export function recordUnmetered(): void {
  unmeteredCalls += 1;
  notify();
}

function add(t: UsageTotals, e: UsageEntry): void {
  t.input += e.input;
  t.output += e.output;
  t.cacheRead += e.cacheRead;
  t.cacheWrite += e.cacheWrite;
  t.calls += 1;
  if (e.costUsd === undefined) t.partialCost = true;
  else t.costUsd += e.costUsd;
}

export function budgetUsd(): number | undefined {
  const raw = (process.env.QA_BUDGET_USD ?? "").trim().replace(",", ".");
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 ? n : undefined;
}

export function usageSnapshot(): UsageSnapshot {
  const total = emptyTotals();
  const byPhase: Record<string, UsageTotals> = {};
  const byUnit: Record<string, UsageTotals> = {};
  for (const e of entries) {
    add(total, e);
    add((byPhase[e.phase] ??= emptyTotals()), e);
    if (e.unit) add((byUnit[e.unit] ??= emptyTotals()), e);
  }
  if (unmeteredCalls > 0) total.unmetered = true;
  return { total, byPhase, byUnit, budgetUsd: budgetUsd() };
}

export function spentUsd(): number {
  return usageSnapshot().total.costUsd;
}

/** true quando QA_BUDGET_USD está definido e o gasto estimado chegou nele. */
export function budgetExceeded(): boolean {
  const b = budgetUsd();
  return b !== undefined && spentUsd() >= b;
}

export function formatUsd(n: number): string {
  if (n < 0.01) return `US$ ${n.toFixed(4)}`;
  return `US$ ${n.toFixed(2)}`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Uma linha: "US$ 0.42 · 120k in (80k cache) · 9k out · 14 chamadas". */
export function formatTotals(t: UsageTotals): string {
  const cost = t.calls ? `${formatUsd(t.costUsd)}${t.partialCost ? "+" : ""}` : "US$ 0";
  const cached = t.cacheRead ? ` (${formatTokens(t.cacheRead)} cache)` : "";
  const inTok = t.input + t.cacheRead + t.cacheWrite;
  return `${cost} · ${formatTokens(inTok)} in${cached} · ${formatTokens(t.output)} out · ${t.calls} chamadas`;
}

/** Grava CUSTO.json + CUSTO.md com o gasto da rodada. */
export function writeUsageReport(jsonPath: string): void {
  const snap = usageSnapshot();
  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify({ at: new Date().toISOString(), ...snap }, null, 2) + "\n", "utf8");
  const lines = [
    "# Custo da rodada (estimado)",
    "",
    `Total: ${formatTotals(snap.total)}`,
    snap.budgetUsd !== undefined ? `Orçamento (QA_BUDGET_USD): ${formatUsd(snap.budgetUsd)}` : "",
    snap.total.unmetered ? "Aviso: o provedor Cursor não informa tokens; essas chamadas não entram no total." : "",
    snap.total.partialCost ? "Aviso: algum modelo não tem preço na tabela; defina LLM_PRICE_INPUT/LLM_PRICE_OUTPUT." : "",
    "",
    "## Por fase",
    "",
    "| Fase | Gasto |",
    "|---|---|",
    ...Object.entries(snap.byPhase).map(([k, v]) => `| ${k} | ${formatTotals(v)} |`),
    "",
  ];
  const units = Object.entries(snap.byUnit);
  if (units.length) {
    lines.push("## Por sub-agente", "", "| Unidade | Gasto |", "|---|---|");
    for (const [k, v] of units) lines.push(`| ${k} | ${formatTotals(v)} |`);
    lines.push("");
  }
  writeFileSync(jsonPath.replace(/\.json$/i, ".md"), lines.filter((l, i, a) => l || a[i - 1]).join("\n"), "utf8");
}

/** Lançado quando o orçamento estoura no meio de uma sessão de agente. */
export class BudgetExceededError extends Error {
  constructor(spent: number, budget: number) {
    super(`orçamento QA_BUDGET_USD atingido (${formatUsd(spent)} de ${formatUsd(budget)})`);
    this.name = "BudgetExceededError";
  }
}

export function assertBudget(): void {
  const b = budgetUsd();
  if (b === undefined) return;
  const spent = spentUsd();
  if (spent >= b) throw new BudgetExceededError(spent, b);
}
