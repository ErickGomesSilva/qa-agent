import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { t } from "../i18n.ts";
import type { Key } from "./keys.ts";
import { handleKey, type KeyHandlerContext } from "./keymap.ts";
import { renderParts } from "./render.ts";
import { screenOf, SCREENS, STEPS, type State } from "./state.ts";
import { makeTestState } from "./test-state.ts";
import { stripAnsi, visibleWidth } from "./theme.ts";

type Calls = { exit: number; paint: number; saveTab: number; onEnterTab: number };

function fakeCtx(): { ctx: KeyHandlerContext; calls: Calls } {
  const calls: Calls = { exit: 0, paint: 0, saveTab: 0, onEnterTab: 0 };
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

  it("só a tela Configurar tem o subtrilho com as etapas F1–F7", () => {
    const config = plain(renderParts(makeTestState({ tab: 2 }), { cols: 100, rows: 30 }).head);
    const sub = config[3]!;
    for (let f = 1; f <= 7; f++) assert.ok(sub.includes(`F${f}`), `F${f} no subtrilho`);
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
