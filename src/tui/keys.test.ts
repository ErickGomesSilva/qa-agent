import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { createKeyDecoder, parseKeys, type Key } from "./keys.ts";

describe("parseKeys", () => {
  it("reconhece teclas básicas (Enter, Tab, Shift+Tab, Backspace, Ctrl+C, Ctrl+S e caracteres)", () => {
    assert.deepEqual(parseKeys("\r\n\t\x1b[Z\x7f\b\x03\x13aZç"), {
      keys: [
        { type: "enter" },
        { type: "enter" },
        { type: "tab", shift: false },
        { type: "tab", shift: true },
        { type: "backspace" },
        { type: "backspace" },
        { type: "ctrl", ch: "c" },
        { type: "ctrl", ch: "s" },
        { type: "char", ch: "a" },
        { type: "char", ch: "Z" },
        { type: "char", ch: "ç" },
      ],
      rest: "",
    });
  });

  it("aceita Buffer UTF-8 e ignora bytes de controle não mapeados", () => {
    const res = parseKeys(Buffer.from("\x00\x01ok", "utf8"));
    assert.deepEqual(res, {
      keys: [
        { type: "char", ch: "o" },
        { type: "char", ch: "k" },
      ],
      rest: "",
    });
  });

  it("reconhece setas via CSI e via SS3", () => {
    assert.deepEqual(parseKeys("\x1b[A\x1b[B\x1b[C\x1b[D"), {
      keys: [{ type: "up" }, { type: "down" }, { type: "right" }, { type: "left" }],
      rest: "",
    });
    assert.deepEqual(parseKeys("\x1bOA\x1bOB\x1bOC\x1bOD"), {
      keys: [{ type: "up" }, { type: "down" }, { type: "right" }, { type: "left" }],
      rest: "",
    });
  });

  it("reconhece F1–F4 via SS3 (ESC O P/Q/R/S) e F5–F10 via CSI (ESC [15~ etc.)", () => {
    assert.deepEqual(parseKeys("\x1bOP\x1bOQ\x1bOR\x1bOS"), {
      keys: [
        { type: "f", n: 1 },
        { type: "f", n: 2 },
        { type: "f", n: 3 },
        { type: "f", n: 4 },
      ],
      rest: "",
    });

    assert.deepEqual(parseKeys("\x1b[15~\x1b[17~\x1b[18~\x1b[19~\x1b[20~\x1b[21~"), {
      keys: [
        { type: "f", n: 5 },
        { type: "f", n: 6 },
        { type: "f", n: 7 },
        { type: "f", n: 8 },
        { type: "f", n: 9 },
        { type: "f", n: 10 },
      ],
      rest: "",
    });
  });

  it("reconhece PageUp, PageDown, Home e End", () => {
    assert.deepEqual(parseKeys("\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[1~\x1b[7~\x1b[4~\x1b[8~"), {
      keys: [
        { type: "pageup" },
        { type: "pagedown" },
        { type: "home" },
        { type: "end" },
        { type: "home" },
        { type: "home" },
        { type: "end" },
        { type: "end" },
      ],
      rest: "",
    });
  });

  it("não emite escape cedo demais quando recebe ESC ou CSI incompleto", () => {
    assert.deepEqual(parseKeys("\x1b"), { keys: [], rest: "\x1b" });
    assert.deepEqual(parseKeys("a\x1b"), { keys: [{ type: "char", ch: "a" }], rest: "\x1b" });
    assert.deepEqual(parseKeys("\x1b["), { keys: [], rest: "\x1b[" });
  });

  it("emite escape seguido do caractere quando ESC precede algo que não é SS3/CSI", () => {
    assert.deepEqual(parseKeys("\x1bx"), {
      keys: [{ type: "escape" }, { type: "char", ch: "x" }],
      rest: "",
    });
  });
});

describe("createKeyDecoder (timer de 40 ms para Esc)", () => {
  function fakeClock() {
    let nextId = 1;
    const timers = new Map<number, { fn: () => void; ms: number }>();
    return {
      setTimer: (fn: () => void, ms: number) => {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimer: (handle: unknown) => {
        timers.delete(handle as number);
      },
      pendingCount: () => timers.size,
      pendingDelays: () => [...timers.values()].map((t) => t.ms),
      fireAll: () => {
        const list = [...timers.entries()];
        timers.clear();
        for (const [, t] of list) t.fn();
      },
    };
  }

  it("emite escape sozinho somente após o timer de 40 ms disparar", () => {
    const clock = fakeClock();
    const got: Key[] = [];
    const decoder = createKeyDecoder((k) => got.push(k), {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    decoder.feed("\x1b");
    assert.deepEqual(got, []);
    assert.deepEqual(clock.pendingDelays(), [40]);

    clock.fireAll();
    assert.deepEqual(got, [{ type: "escape" }]);
    assert.equal(clock.pendingCount(), 0);
  });

  it("cancela o timer do Esc quando o restante da sequência chega em chunks separados", () => {
    const clock = fakeClock();
    const got: Key[] = [];
    const decoder = createKeyDecoder((k) => got.push(k), {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    decoder.feed("\x1b");
    assert.deepEqual(got, []);
    assert.equal(clock.pendingCount(), 1);

    decoder.feed("[A");
    assert.equal(clock.pendingCount(), 0);
    assert.deepEqual(got, [{ type: "up" }]);

    // CSI dividido em 2 partes: "\x1b[" + "15~" => F5
    decoder.feed("\x1b[");
    assert.equal(got.length, 1);
    decoder.feed("15~");
    assert.deepEqual(got, [{ type: "up" }, { type: "f", n: 5 }]);
  });

  it("dispose cancela timer pendente e impede emissão tardia", () => {
    const clock = fakeClock();
    const got: Key[] = [];
    const decoder = createKeyDecoder((k) => got.push(k), {
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    decoder.feed("\x1b");
    assert.equal(clock.pendingCount(), 1);
    decoder.dispose();
    assert.equal(clock.pendingCount(), 0);
    clock.fireAll();
    assert.deepEqual(got, []);
  });
});
