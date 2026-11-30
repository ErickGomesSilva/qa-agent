import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { coalesceLogLines, wrapVisible } from "./text.ts";
import { ink, theme, visibleWidth } from "./theme.ts";

describe("wrapVisible", () => {
  it("devolve linha vazia para string vazia ou só ANSI", () => {
    assert.deepEqual(wrapVisible("", 40), [""]);
    assert.deepEqual(wrapVisible(ink("", theme.ok), 40), [""]);
  });

  it("mantém texto curto em uma única linha", () => {
    assert.deepEqual(wrapVisible("olá mundo", 20), ["olá mundo"]);
  });

  it("quebra respeitando a largura máxima visível e ignora sequências ANSI", () => {
    const colored = `${ink("Primeira", theme.accentHi)} ${ink("segunda", theme.info)} terceira quarta`;
    const lines = wrapVisible(colored, 16);
    assert.ok(lines.length >= 2);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 16, `linha excedeu largura 16: "${line}"`);
    }
    assert.equal(lines.join(" ").replace(/\s+/g, " ").trim(), "Primeira segunda terceira quarta");
  });

  it("preserva quebras de linha explícitas", () => {
    const lines = wrapVisible("linha um\nlinha dois\nlinha tres", 30);
    assert.deepEqual(lines, ["linha um", "linha dois", "linha tres"]);
  });

  it("quebra palavra maior que a largura em pedaços que cabem na largura", () => {
    const word = "abcdefghij1234567890";
    const lines = wrapVisible(word, 8);
    assert.deepEqual(lines, ["abcdefgh", "ij123456", "7890"]);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 8);
    }
  });

  it("impõe largura mínima de 8 colunas quando width < 8", () => {
    const lines = wrapVisible("1234567890", 3);
    assert.deepEqual(lines, ["12345678", "90"]);
  });
});

describe("coalesceLogLines", () => {
  it("remove timestamps ISO, separa linhas de evento e agrupa fragmentos curtos", () => {
    const out = coalesceLogLines([
      "2026-01-01T10:00:00.000Z Playwright rodada 1",
      "2026-01-01T10:00:01.000Z analisando ",
      "2026-01-01T10:00:01.100Z rota /login.",
      "",
      "2026-01-01T10:00:02.000Z Fim: passed",
    ]);
    assert.deepEqual(out, ["Playwright rodada 1", "analisandorota /login.", "Fim: passed"]);
  });
});
