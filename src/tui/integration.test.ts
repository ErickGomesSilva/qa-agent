import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getLocale, t } from "../i18n.ts";
import type { Key } from "./keys.ts";
import { handleKey, type KeyHandlerContext } from "./keymap.ts";
import { lastRunLines, renderParts, scrollToFocus } from "./render.ts";
import type { OrchestratorRun } from "../types.ts";
import {
  chaveFieldCount,
  credsTabOrder,
  MISSION_FIELDS,
  opcoesFieldCount,
  parseBudget,
  screenOf,
  SCREENS,
  STEPS,
  toggleGate,
  type State,
} from "./state.ts";
import { makeTestState } from "./test-state.ts";
import { stripAnsi, visibleWidth } from "./theme.ts";

type Calls = { exit: number; paint: number; saveTab: number; onEnterTab: number; locales: string[]; env: Record<string, string>[] };

function fakeCtx(): { ctx: KeyHandlerContext; calls: Calls } {
  const calls: Calls = { exit: 0, paint: 0, saveTab: 0, onEnterTab: 0, locales: [], env: [] };
  const ctx: KeyHandlerContext = {
    exit: () => {
      calls.exit++;
    },
    paint: () => {
      calls.paint++;
    },
    saveTab: async () => {
      calls.saveTab++;
    },
    onEnterTab: async () => {
      calls.onEnterTab++;
    },
    getRows: () => 30,
    saveLocale: (l) => {
      calls.locales.push(l);
    },
    // Como o upsertEnv, aplica em process.env — mas não escreve o .env.
    saveEnv: (updates) => {
      calls.env.push(updates);
      Object.assign(process.env, updates);
    },
  };
  return { ctx, calls };
}

async function press(state: State, ctx: KeyHandlerContext, ...keys: Key[]): Promise<void> {
  for (const k of keys) await handleKey(state, k, ctx);
}

const plain = (lines: string[]) => lines.map((l) => stripAnsi(l).trimEnd());

describe("telas: screenOf", () => {
  it("F1–F7 = configurar, F8 = missão, F9 = resultados, F10 = feed", () => {
    const got = STEPS.map((_, tab) => screenOf(tab));
    assert.deepEqual(got, [
      "configurar",
      "configurar",
      "configurar",
      "configurar",
      "configurar",
      "configurar",
      "configurar",
      "missao",
      "resultados",
      "feed",
    ]);
  });
});

describe("handleKey: F1–F10 continuam como atalho", () => {
  for (let n = 1; n <= 10; n++) {
    it(`F${n} leva à aba ${STEPS[n - 1]}`, async () => {
      const state = makeTestState({ tab: 3, field: 2, flash: "antes" });
      const { ctx, calls } = fakeCtx();
      await press(state, ctx, { type: "f", n });
      assert.equal(state.tab, n - 1);
      assert.equal(state.field, 0);
      assert.equal(state.flash, "");
      assert.equal(calls.onEnterTab, 1);
      assert.equal(calls.exit, 0);
    });
  }
});

describe("render: cabeçalho por telas", () => {
  it("o cabeçalho tem sempre 6 linhas, então o corpo das abas mantém a altura", () => {
    for (let tab = 0; tab < 10; tab++) {
      const p = renderParts(makeTestState({ tab }), { cols: 100, rows: 30 });
      assert.equal(p.head.length, 6, `aba ${tab + 1}`);
      assert.equal(p.body.length, 30 - 6 - 2, `aba ${tab + 1}`);
      assert.equal(p.foot.length, 2, `aba ${tab + 1}`);
    }
  });

  it("em 100 colunas o trilho mostra as 4 telas com o atalho de cada uma", () => {
    const head = plain(renderParts(makeTestState({ tab: 7 }), { cols: 100, rows: 30 }).head).join("\n");
    for (const sc of SCREENS) assert.ok(head.includes(t(`screen.${sc}`).toUpperCase()), sc);
    for (const k of ["F1–F7", "F8", "F9", "F10"]) assert.ok(head.includes(k), k);
  });

  it("só a tela Configurar tem o subtrilho, com as 5 estações (F1–F2 e F4–F5 fundidas)", () => {
    const config = plain(renderParts(makeTestState({ tab: 2 }), { cols: 100, rows: 30 }).head);
    const sub = config[3]!;
    for (const k of ["F1–F2", "F3", "F4–F5", "F6", "F7"]) assert.ok(sub.includes(k), `${k} no subtrilho`);
    assert.ok(sub.includes(t("station.llm").toUpperCase()));
    assert.ok(sub.includes(t("station.alvo").toUpperCase()));
    assert.ok(!sub.includes("F8"));

    const missao = plain(renderParts(makeTestState({ tab: 7 }), { cols: 100, rows: 30 }).head);
    assert.ok(missao[3]!.startsWith("━"), "sem subtrilho fora da Configurar");
  });

  it("nenhuma linha passa da largura do terminal (48 a 160 colunas)", () => {
    for (const cols of [48, 60, 80, 100, 160]) {
      for (let tab = 0; tab < 10; tab++) {
        const p = renderParts(makeTestState({ tab }), { cols, rows: 30 });
        for (const line of [...p.head, ...p.body, ...p.foot]) {
          assert.ok(visibleWidth(line) <= cols, `aba ${tab + 1} @${cols}: ${visibleWidth(line)} > ${cols}`);
        }
      }
    }
  });

  it("em 48 colunas o trilho ainda mostra as 4 telas sem cortar", () => {
    const rail = plain(renderParts(makeTestState({ tab: 9 }), { cols: 48, rows: 30 }).head)[2]!;
    for (const sc of SCREENS) assert.ok(rail.includes(t(`screen.${sc}`).toUpperCase()), sc);
    assert.ok(!rail.includes("…"));
  });
});

describe("handleKey: Esc com a rodada parada pede confirmação", () => {
  it("Esc não sai: abre a pergunta e o rodapé mostra a confirmação", async () => {
    const state = makeTestState({ tab: 1 });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "escape" });
    assert.equal(calls.exit, 0);
    assert.equal(state.confirmExit, true);
    const foot = plain(renderParts(state, { cols: 100, rows: 30 }).foot).join("\n");
    assert.ok(foot.includes(t("exit.confirm")));
  });

  for (const [nome, key] of [
    ["Enter", { type: "enter" }],
    ["s", { type: "char", ch: "s" }],
    ["S", { type: "char", ch: "S" }],
    ["y", { type: "char", ch: "y" }],
  ] as [string, Key][]) {
    it(`Esc e depois ${nome} sai`, async () => {
      const state = makeTestState({ tab: 0 });
      const { ctx, calls } = fakeCtx();
      await press(state, ctx, { type: "escape" }, key);
      assert.equal(calls.exit, 1);
    });
  }

  it("Esc duas vezes cancela e não sai", async () => {
    const state = makeTestState({ tab: 0 });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "escape" }, { type: "escape" });
    assert.equal(calls.exit, 0);
    assert.equal(state.confirmExit, false);
  });

  it("n cancela", async () => {
    const state = makeTestState({ tab: 0 });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "escape" }, { type: "char", ch: "n" });
    assert.equal(calls.exit, 0);
    assert.equal(state.confirmExit, false);
  });

  it("outra tecla cancela e não vaza para a aba", async () => {
    const state = makeTestState({ tab: STEPS.indexOf("url") });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "escape" }, { type: "char", ch: "x" });
    assert.equal(calls.exit, 0);
    assert.equal(state.confirmExit, false);
    assert.equal(state.draft.url, "", "o x não pode ter sido digitado no campo");
    await press(state, ctx, { type: "char", ch: "x" });
    assert.equal(state.draft.url, "x", "depois de cancelar, a digitação volta ao normal");
  });

  it("F-tecla com a pergunta aberta só cancela (não troca de aba)", async () => {
    const state = makeTestState({ tab: 0 });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "escape" }, { type: "f", n: 8 });
    assert.equal(state.tab, 0);
    assert.equal(state.confirmExit, false);
    assert.equal(calls.onEnterTab, 0);
  });

  it("Ctrl+C sai na hora, com ou sem a pergunta aberta", async () => {
    const a = makeTestState();
    const ca = fakeCtx();
    await press(a, ca.ctx, { type: "ctrl", ch: "c" });
    assert.equal(ca.calls.exit, 1);

    const b = makeTestState();
    const cb = fakeCtx();
    await press(b, cb.ctx, { type: "escape" }, { type: "ctrl", ch: "c" });
    assert.equal(cb.calls.exit, 1);
  });
});

describe("handleKey: com a rodada em andamento, Esc e P continuam pedindo pausa", () => {
  for (const [nome, key] of [
    ["Esc", { type: "escape" }],
    ["p", { type: "char", ch: "p" }],
    ["P", { type: "char", ch: "P" }],
  ] as [string, Key][]) {
    it(`${nome} não sai nem abre a pergunta`, async () => {
      const state = makeTestState({ tab: 7, running: true });
      const { ctx, calls } = fakeCtx();
      await press(state, ctx, key);
      assert.equal(calls.exit, 0);
      assert.equal(state.confirmExit, false);
      // Sem rodada registrada no store, o pedido de pausa responde "nenhuma rodada".
      assert.equal(state.flash, t("app.pauseNoRun"));
    });
  }
});

const tabOf = (id: (typeof STEPS)[number]) => STEPS.indexOf(id);
const body = (state: State, rows = 30) => plain(renderParts(state, { cols: 100, rows }).body).join("\n");

describe("estação LLM (F1+F2)", () => {
  it("mostra as duas seções no mesmo corpo", () => {
    for (const tab of [tabOf("chave"), tabOf("modelo")]) {
      const b = body(makeTestState({ tab }), 60);
      assert.ok(/F1\s+\S/.test(b) && b.includes(t("chave.provider")), `seção da chave (aba ${tab + 1})`);
      assert.ok(b.includes(t("modelo.intro")), `seção do modelo (aba ${tab + 1})`);
    }
  });

  it("o provedor aparece uma vez só (a seção do modelo não repete)", () => {
    const b = body(makeTestState({ tab: tabOf("modelo") }), 60);
    // A linha de escolha do provedor (chips "1 CURSOR  2 OPENAI …") só existe na seção da chave.
    assert.equal(b.split("1 CURSOR").length - 1, 1);
  });

  it("Tab no último campo da chave desce para o modelo; Tab no modelo volta ao 1º campo da chave", async () => {
    const state = makeTestState({ tab: tabOf("chave") });
    state.field = chaveFieldCount(state) - 1;
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "tab", shift: false });
    assert.equal(STEPS[state.tab], "modelo");
    assert.equal(calls.onEnterTab, 1, "entrar no modelo carrega a lista como a F2");
    await press(state, ctx, { type: "tab", shift: false });
    assert.equal(STEPS[state.tab], "chave");
    assert.equal(state.field, 0);
  });

  it("Shift+Tab no modelo volta ao último campo da chave; dentro da chave o Tab não sai", async () => {
    const state = makeTestState({ tab: tabOf("modelo") });
    state.draft.provider = "openai";
    const { ctx } = fakeCtx();
    await press(state, ctx, { type: "tab", shift: true });
    assert.equal(STEPS[state.tab], "chave");
    assert.equal(state.field, chaveFieldCount(state) - 1);
    await press(state, ctx, { type: "tab", shift: true });
    assert.equal(STEPS[state.tab], "chave");
    assert.equal(state.field, chaveFieldCount(state) - 2);
  });

  it("no modelo, setas e dígitos não mexem mais no provedor", async () => {
    const state = makeTestState({ tab: tabOf("modelo") });
    const { ctx } = fakeCtx();
    await press(state, ctx, { type: "right" }, { type: "char", ch: "2" });
    assert.equal(state.draft.provider, "cursor");
    assert.equal(state.draft.llmBaseUrl, "https://api.openai.com/v1");
  });
});

describe("estação Alvo (F4+F5)", () => {
  it("Tab na URL desce para o 1º campo das credenciais", async () => {
    const state = makeTestState({ tab: tabOf("url") });
    const { ctx } = fakeCtx();
    await press(state, ctx, { type: "tab", shift: false });
    assert.equal(STEPS[state.tab], "credenciais");
    assert.equal(state.field, credsTabOrder(state)[0]);
  });

  it("Tab no último campo das credenciais volta para a URL; Shift+Tab na URL vai ao último", async () => {
    const state = makeTestState({ tab: tabOf("credenciais") });
    const order = credsTabOrder(state);
    state.field = order[order.length - 1]!;
    const { ctx } = fakeCtx();
    await press(state, ctx, { type: "tab", shift: false });
    assert.equal(STEPS[state.tab], "url");
    assert.equal(state.field, 0);
    await press(state, ctx, { type: "tab", shift: true });
    assert.equal(STEPS[state.tab], "credenciais");
    assert.equal(state.field, order[order.length - 1]);
  });

  it("a URL só recebe digitação quando é a seção ativa", async () => {
    const state = makeTestState({ tab: tabOf("credenciais") });
    state.field = 0;
    const { ctx } = fakeCtx();
    await press(state, ctx, { type: "char", ch: "x" });
    assert.equal(state.draft.url, "");
  });
});

describe("corpo rola até o campo em foco", () => {
  it("na F7, o último campo (grep) fica visível e aparece a seta do que ficou acima", () => {
    const state = makeTestState({ tab: tabOf("opcoes") });
    state.field = opcoesFieldCount() - 1;
    const b = body(state);
    assert.ok(b.includes(t("opcoes.grep").toUpperCase()));
    assert.ok(b.includes("↑"));
  });

  it("na F7 com o 1º campo em foco não há seta para cima, mas há para baixo", () => {
    const b = body(makeTestState({ tab: tabOf("opcoes") }));
    assert.ok(!b.includes("↑"));
    assert.ok(b.includes("↓"));
  });

  it("ao entrar na F5 a rolagem começa no título da seção", () => {
    const lines = plain(renderParts(makeTestState({ tab: tabOf("credenciais") }), { cols: 100, rows: 30 }).body);
    assert.ok(/F5\s+\S/.test(lines[1]!), lines[1]);
  });
});

describe("idioma: sai da F7 e vai para a F12", () => {
  it("a F7 não tem mais a linha de idioma e tem 11 campos", () => {
    const b = body(makeTestState({ tab: tabOf("opcoes") }), 60);
    assert.ok(!b.includes("PT-BR"));
    assert.equal(opcoesFieldCount(), 11);
  });

  it("F12 alterna o idioma em qualquer tela, sem trocar de aba", async () => {
    for (const tab of [0, 7, 9]) {
      const state = makeTestState({ tab });
      const { ctx, calls } = fakeCtx();
      await press(state, ctx, { type: "f", n: 12 });
      assert.equal(state.tab, tab);
      assert.deepEqual(calls.locales, [getLocale() === "pt-BR" ? "en-US" : "pt-BR"]);
    }
  });
});

describe("Missão: orçamento e aprovações", () => {
  const saved = { budget: process.env.QA_BUDGET_USD, aprovar: process.env.QA_APROVAR };
  beforeEach(() => {
    process.env.QA_BUDGET_USD = "";
    process.env.QA_APROVAR = "";
  });
  afterEach(() => {
    process.env.QA_BUDGET_USD = saved.budget ?? "";
    process.env.QA_APROVAR = saved.aprovar ?? "";
  });
  const field = (f: (typeof MISSION_FIELDS)[number]) => MISSION_FIELDS.indexOf(f);
  const missao = (over: Partial<State> = {}) => makeTestState({ tab: tabOf("app"), ...over });

  it("parseBudget: vazio = sem teto, vírgula vira ponto, zero/negativo/texto são inválidos", () => {
    assert.equal(parseBudget(""), "");
    assert.equal(parseBudget("  "), "");
    assert.equal(parseBudget("5"), "5");
    assert.equal(parseBudget("2,50"), "2.5");
    assert.equal(parseBudget("0"), undefined);
    assert.equal(parseBudget("-1"), undefined);
    assert.equal(parseBudget("abc"), undefined);
  });

  it("toggleGate liga e desliga sem perder outros gates", () => {
    assert.deepEqual(toggleGate([], "roteiro"), ["roteiro"]);
    assert.deepEqual(toggleGate(["outro", "roteiro"], "roteiro"), ["outro"]);
    assert.deepEqual(toggleGate(["outro"], "specs"), ["outro", "specs"]);
  });

  it("Tab percorre Iniciar → Orçamento → roteiro → specs e volta", async () => {
    const state = missao();
    const { ctx } = fakeCtx();
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      await press(state, ctx, { type: "tab", shift: false });
      seen.push(state.field);
    }
    assert.deepEqual(seen, [1, 2, 3, 0]);
    await press(state, ctx, { type: "tab", shift: true });
    assert.equal(state.field, 3);
  });

  it("Enter em Iniciar continua iniciando a rodada", async () => {
    const state = missao();
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "enter" });
    assert.equal(calls.saveTab, 1);
  });

  it("no Orçamento: só aceita dígito, vírgula e ponto; Enter grava QA_BUDGET_USD e não inicia", async () => {
    const state = missao({ field: field("orcamento") });
    const { ctx, calls } = fakeCtx();
    for (const ch of ["2", "x", ",", "5"]) await press(state, ctx, { type: "char", ch });
    assert.equal(state.draft.budget, "2,5");
    await press(state, ctx, { type: "enter" });
    assert.deepEqual(calls.env, [{ QA_BUDGET_USD: "2.5" }]);
    assert.equal(calls.saveTab, 0);
    assert.equal(state.flash, t("missao.budgetSaved", { value: "2.5" }));
  });

  it("orçamento inválido não grava; vazio grava sem teto", async () => {
    const state = missao({ field: field("orcamento") });
    state.draft.budget = "0";
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "enter" });
    assert.deepEqual(calls.env, []);
    assert.equal(state.flashErr, true);
    state.draft.budget = "";
    await press(state, ctx, { type: "enter" });
    assert.deepEqual(calls.env, [{ QA_BUDGET_USD: "" }]);
    assert.equal(state.flash, t("missao.budgetCleared"));
  });

  it("Espaço ou Enter nos gates liga e desliga em QA_APROVAR, preservando outros nomes", async () => {
    process.env.QA_APROVAR = "outro";
    const state = missao({ field: field("roteiro") });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "char", ch: " " });
    assert.equal(process.env.QA_APROVAR, "outro,roteiro");
    state.field = field("specs");
    await press(state, ctx, { type: "enter" });
    assert.equal(process.env.QA_APROVAR, "outro,roteiro,specs");
    state.field = field("roteiro");
    await press(state, ctx, { type: "enter" });
    assert.equal(process.env.QA_APROVAR, "outro,specs");
    assert.equal(calls.saveTab, 0);
  });

  it("com a rodada em andamento a Missão fica só leitura", async () => {
    const state = missao({ running: true, field: 0 });
    const { ctx, calls } = fakeCtx();
    await press(state, ctx, { type: "tab", shift: false }, { type: "char", ch: "9" }, { type: "char", ch: " " });
    assert.equal(state.field, 0);
    assert.equal(state.draft.budget, "");
    assert.deepEqual(calls.env, []);
  });

  it("o quadro mostra os controles; rodando, sem o Iniciar e com aviso de só leitura", () => {
    const parado = body(missao());
    assert.ok(parado.includes(t("missao.controls")));
    assert.ok(parado.includes(t("missao.start")));
    assert.ok(parado.includes(t("missao.budget")));
    assert.ok(parado.includes(t("missao.gateRoteiro")) && parado.includes(t("missao.gateSpecs")));

    const rodando = body(missao({ running: true }));
    assert.ok(rodando.includes(t("missao.controlsRunning")));
    assert.ok(!rodando.includes(t("missao.start")));
    assert.ok(rodando.includes(t("missao.budget")));
  });

  it("orçamento gravado aparece em US$ e os gates ligados aparecem com a pausa", () => {
    process.env.QA_BUDGET_USD = "5";
    process.env.QA_APROVAR = "specs";
    const b = body(missao());
    assert.ok(b.includes("US$ 5"), b);
    assert.ok(b.includes(t("missao.gateSpecsOn")));
  });
});

describe("Resultados (F9)", () => {
  const run = (over: Partial<OrchestratorRun> = {}) =>
    ({
      id: "r1",
      status: "passed",
      rounds: 2,
      playwright: { stats: { expected: 8, unexpected: 1, skipped: 2 } },
      stuckCases: [{ title: "x", attempts: 3, reason: "travou" }],
      productFindings: [],
      ...over,
    }) as unknown as OrchestratorRun;

  it("a tela se chama Resultados no trilho e no quadro", () => {
    const p = renderParts(makeTestState({ tab: tabOf("resumos") }), { cols: 100, rows: 30 });
    assert.ok(plain(p.body)[0]!.includes(t("tab.resumos")));
    assert.equal(t("tab.resumos"), t("screen.resultados"));
  });

  it("sem rodada nesta sessão não mostra o bloco da última rodada", () => {
    assert.ok(!body(makeTestState({ tab: tabOf("resumos") })).includes(t("results.lastRun", { status: "passed", rounds: 2 })));
  });

  it("com rodada, o topo mostra status, Playwright, travados e achados de PRODUTO", () => {
    const b = body(makeTestState({ tab: tabOf("resumos"), lastRun: run() }));
    assert.ok(b.includes(t("results.lastRun", { status: "passed", rounds: 2 })));
    assert.ok(b.includes(t("app.playwrightStats", { passed: 8, failed: 1, skipped: 2, total: 11 })));
    assert.ok(b.includes(t("results.stuck", { n: 1 })));
    assert.ok(b.includes(t("results.produto", { n: 0 })));
  });

  it("lastRunLines não passa da largura e funciona sem Playwright", () => {
    for (const w of [44, 96]) {
      for (const l of lastRunLines(run({ playwright: undefined, status: "error" }), w)) {
        assert.ok(visibleWidth(l) <= w + 2, `${visibleWidth(l)} > ${w + 2}`);
      }
    }
  });

  it("scrollToFocus mantém o item selecionado à vista e indica o que ficou de fora", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `item ${i}`);
    const view = plain(scrollToFocus(lines, 40, 10));
    assert.equal(view.length, 10);
    assert.ok(view.some((l) => l === "item 40"));
    assert.ok(view[0]!.includes("↑"));
    assert.ok(view[9]!.includes("↓"));
    assert.deepEqual(scrollToFocus(lines.slice(0, 5), 3, 10), lines.slice(0, 5));
  });
});
