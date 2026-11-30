import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { UsageSnapshot, UsageTotals } from "../llm/usage.ts";
import type { MissionState } from "../mission-state.ts";
import { costChip, missionPanelLines } from "./mission-panel.ts";
import { spinnerFrame, stripAnsi, theme } from "./theme.ts";

function emptyTotals(over: Partial<UsageTotals> = {}): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    calls: 0,
    costUsd: 0,
    partialCost: false,
    unmetered: false,
    ...over,
  };
}

function makeUsage(over: Partial<UsageSnapshot> = {}): UsageSnapshot {
  return {
    total: emptyTotals(),
    byPhase: {},
    byUnit: {},
    ...over,
  };
}

function makeState(over: Partial<MissionState> = {}): MissionState {
  return {
    version: 1,
    runId: "run-1",
    mode: "full",
    updatedAt: "2026-01-01T10:05:00.000Z",
    phases: [
      {
        id: "requisitos",
        label: "Requisitos sincronizados",
        status: "concluida",
        startedAt: "2026-01-01T10:00:00.000Z",
        endedAt: "2026-01-01T10:00:12.000Z",
      },
      {
        id: "mapa",
        label: "Mapa por perfil + roteiro",
        status: "rodando",
        startedAt: "2026-01-01T10:00:12.000Z",
      },
      { id: "geracao", label: "Geração de specs", status: "pendente" },
    ],
    units: {},
    gates: {},
    ...over,
  };
}

describe("missionPanelLines", () => {
  it("exibe mensagem orientativa quando não há rodada / fases", () => {
    const lines = missionPanelLines({
      width: 70,
      tick: 0,
      state: makeState({ phases: [] }),
      usage: makeUsage(),
    });
    assert.equal(lines.length, 1);
    assert.match(stripAnsi(lines[0]!), /Nenhuma rodada ainda\. Enter inicia a etapa escolhida na F7\./);
  });

  it("renderiza checkpoints com ícones por status, duração e custo da fase", () => {
    const state = makeState({
      phases: [
        {
          id: "requisitos",
          label: "Requisitos",
          status: "concluida",
          startedAt: "2026-01-01T10:00:00.000Z",
          endedAt: "2026-01-01T10:00:15.000Z",
        },
        {
          id: "mapa",
          label: "Mapa",
          status: "rodando",
          startedAt: "2026-01-01T10:00:15.000Z",
          endedAt: "2026-01-01T10:02:20.000Z",
        },
        { id: "geracao", label: "Geração", status: "pausada" },
        { id: "logica", label: "Lógica", status: "falhou" },
        { id: "jornada", label: "Jornada", status: "pulada" },
        { id: "playwright", label: "Playwright", status: "pendente" },
      ],
    });
    const usage = makeUsage({
      total: emptyTotals({ calls: 3, input: 1000, output: 500, costUsd: 0.25 }),
      byPhase: {
        requisitos: emptyTotals({ calls: 1, costUsd: 0.05 }),
        mapa: emptyTotals({ calls: 2, costUsd: 0.2 }),
      },
    });

    const tick = 3;
    const raw = missionPanelLines({ width: 70, tick, state, usage });
    const plain = raw.map(stripAnsi);

    assert.ok(plain.includes("CHECKPOINTS"));
    assert.ok(plain.some((l) => l.startsWith("✓ Requisitos") && l.includes("15s") && l.includes("US$ 0.05")));
    assert.ok(plain.some((l) => l.startsWith(`${spinnerFrame(tick)} Mapa`) && l.includes("2m05s") && l.includes("US$ 0.20")));
    assert.ok(plain.some((l) => l.startsWith("⏸ Geração")));
    assert.ok(plain.some((l) => l.startsWith("✖ Lógica")));
    assert.ok(plain.some((l) => l.startsWith("– Jornada")));
    assert.ok(plain.some((l) => l.startsWith("○ Playwright")));
  });

  it("exibe mensagens específicas de pausa para usuario, orcamento e aprovacao", () => {
    const cases: Array<{ motivo: "usuario" | "orcamento" | "aprovacao"; expected: RegExp }> = [
      { motivo: "usuario", expected: /pausada por você \(P\/Esc\) — Enter retoma do checkpoint/ },
      { motivo: "orcamento", expected: /orçamento QA_BUDGET_USD atingido/ },
      { motivo: "aprovacao", expected: /aguardando sua aprovação/ },
    ];

    for (const c of cases) {
      const state = makeState({
        pausa: { motivo: c.motivo, fase: "mapa", at: "2026-01-01T10:01:00.000Z" },
      });
      const plain = missionPanelLines({ width: 80, tick: 0, state, usage: makeUsage() }).map(stripAnsi);
      assert.ok(plain.some((l) => c.expected.test(l)), `Esperava mensagem de pausa para ${c.motivo}`);
    }
  });

  it("renderiza barra de orçamento com faixas de cor e aviso unmetered do Cursor", () => {
    const state = makeState();

    const okLines = missionPanelLines({
      width: 70,
      tick: 0,
      state,
      usage: makeUsage({
        total: emptyTotals({ calls: 2, input: 1000, output: 200, costUsd: 0.5, unmetered: true }),
        budgetUsd: 2.0,
      }),
    });
    const okBudgetLine = okLines.find((l) => stripAnsi(l).includes("US$ 0.50 de US$ 2.00"));
    assert.ok(okBudgetLine);
    assert.ok(okBudgetLine.includes(theme.ok));
    assert.ok(okLines.some((l) => stripAnsi(l).includes("Cursor não informa tokens")));

    const warnLines = missionPanelLines({
      width: 70,
      tick: 0,
      state,
      usage: makeUsage({
        total: emptyTotals({ calls: 4, costUsd: 1.7 }),
        budgetUsd: 2.0,
      }),
    });
    const warnBudgetLine = warnLines.find((l) => stripAnsi(l).includes("US$ 1.70 de US$ 2.00"));
    assert.ok(warnBudgetLine?.includes(theme.warn));

    const errLines = missionPanelLines({
      width: 70,
      tick: 0,
      state,
      usage: makeUsage({
        total: emptyTotals({ calls: 6, costUsd: 2.5 }),
        budgetUsd: 2.0,
      }),
    });
    const errBudgetLine = errLines.find((l) => stripAnsi(l).includes("US$ 2.50 de US$ 2.00"));
    assert.ok(errBudgetLine?.includes(theme.err));
  });

  it("renderiza sub-agentes ordenados, filtra antigos, exibe resumo em falha/parcial e aplica maxUnits", () => {
    const state = makeState({
      units: {
        old: {
          id: "old",
          kind: "gerador-us",
          label: "US_ANTIGA",
          status: "concluida",
          attempts: 1,
          updatedAt: "2026-01-01T09:59:00.000Z", // anterior a phases[0].startedAt
        },
        uDone: {
          id: "uDone",
          kind: "gerador-us",
          label: "US_OK",
          status: "concluida",
          attempts: 1,
          resumo: "nao deve aparecer",
          updatedAt: "2026-01-01T10:01:00.000Z",
        },
        uRun: {
          id: "uRun",
          kind: "gerador-us",
          label: "US_RODANDO",
          status: "rodando",
          attempts: 1,
          resumo: "tambem nao aparece",
          updatedAt: "2026-01-01T10:00:30.000Z",
        },
        uFail: {
          id: "uFail",
          kind: "corretor",
          label: "US_FALHOU",
          status: "falhou",
          attempts: 2,
          resumo: "erro de seletor",
          updatedAt: "2026-01-01T10:02:00.000Z",
        },
        uPartial: {
          id: "uPartial",
          kind: "corretor",
          label: "US_PARCIAL",
          status: "parcial",
          attempts: 1,
          resumo: "faltou 1 CA",
          updatedAt: "2026-01-01T10:01:30.000Z",
        },
      },
    });
    const usage = makeUsage({
      total: emptyTotals({ calls: 2, costUsd: 0.15 }),
      byUnit: {
        uFail: emptyTotals({ calls: 1, costUsd: 0.08 }),
      },
    });

    const tick = 1;
    const plain = missionPanelLines({ width: 70, tick, state, usage, maxUnits: 3 }).map(stripAnsi);
    const headerIdx = plain.findIndex((l) => l.startsWith("SUB-AGENTES"));
    assert.ok(headerIdx >= 0);
    assert.match(plain[headerIdx]!, /1 rodando · 1\/4 concluídos/);

    // Unidade antiga filtrada
    assert.ok(!plain.some((l) => l.includes("US_ANTIGA")));

    // Ordem: rodando primeiro, depois updatedAt desc (uFail 10:02, uPartial 10:01:30); uDone fica no overflow (+1)
    const afterHeader = plain.slice(headerIdx + 1);
    assert.ok(afterHeader[0]!.startsWith(`${spinnerFrame(tick)} US_RODANDO`));
    assert.ok(afterHeader[1]!.startsWith("✖ US_FALHOU") && afterHeader[1]!.includes("US$ 0.08"));
    assert.ok(afterHeader[2]!.includes("erro de seletor"));
    assert.ok(afterHeader[3]!.startsWith("◐ US_PARCIAL"));
    assert.ok(afterHeader[4]!.includes("faltou 1 CA"));
    assert.ok(afterHeader.some((l) => l.includes("… +1 (detalhe em scripts/falhas/ESTADO.json)")));
    assert.ok(!plain.some((l) => l.includes("nao deve aparecer")));
    assert.ok(!plain.some((l) => l.includes("tambem nao aparece")));
  });
});

describe("costChip", () => {
  it("retorna vazio sem chamadas e formata custo com e sem orçamento", () => {
    assert.equal(costChip(makeUsage()), "");
    assert.equal(
      costChip(makeUsage({ total: emptyTotals({ calls: 2, costUsd: 0.42 }) })),
      "US$ 0.42",
    );
    assert.equal(
      costChip(makeUsage({ total: emptyTotals({ calls: 2, costUsd: 0.42 }), budgetUsd: 2 })),
      "US$ 0.42/2.00",
    );
  });
});
