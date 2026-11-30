export type Key =
  | { type: "f"; n: number }
  | { type: "char"; ch: string }
  | { type: "enter" }
  | { type: "tab"; shift: boolean }
  | { type: "backspace" }
  | { type: "escape" }
  | { type: "left" }
  | { type: "right" }
  | { type: "up" }
  | { type: "down" }
  | { type: "pageup" }
  | { type: "pagedown" }
  | { type: "home" }
  | { type: "end" }
  | { type: "ctrl"; ch: string };

const F_CSI: Record<string, number> = {
  "11": 1,
  "12": 2,
  "13": 3,
  "14": 4,
  "15": 5,
  "17": 6,
  "18": 7,
  "19": 8,
  "20": 9,
  "21": 10,
  "23": 11,
  "24": 12,
};

export type ParseKeysResult = {
  keys: Key[];
  rest: string;
};

/**
 * Parser puro de sequências ANSI/teclado.
 * Devolve as teclas completas reconhecidas e o resto pendente (ex.: "\x1b" ou "\x1b[").
 */
export function parseKeys(input: string | Buffer): ParseKeysResult {
  let buf = typeof input === "string" ? input : input.toString("utf8");
  const keys: Key[] = [];

  while (buf.length) {
    const c0 = buf[0];
    if (c0 !== "\x1b") {
      const ch = buf[0] ?? "";
      buf = buf.slice(1);
      if (ch === "\r" || ch === "\n") keys.push({ type: "enter" });
      else if (ch === "\t") keys.push({ type: "tab", shift: false });
      else if (ch === "\x7f" || ch === "\b") keys.push({ type: "backspace" });
      else if (ch === "\x03") keys.push({ type: "ctrl", ch: "c" });
      else if (ch === "\x13") keys.push({ type: "ctrl", ch: "s" });
      else if (ch < " ") continue;
      else keys.push({ type: "char", ch });
      continue;
    }

    if (buf.length === 1) {
      return { keys, rest: buf };
    }

    // SS3: ESC O P/Q/R/S = F1-F4  | ESC O A/B/C/D arrows
    if (buf[1] === "O" && buf.length >= 3) {
      const t = buf[2] ?? "";
      buf = buf.slice(3);
      const f = { P: 1, Q: 2, R: 3, S: 4 }[t];
      if (f) keys.push({ type: "f", n: f });
      else if (t === "A") keys.push({ type: "up" });
      else if (t === "B") keys.push({ type: "down" });
      else if (t === "C") keys.push({ type: "right" });
      else if (t === "D") keys.push({ type: "left" });
      continue;
    }

    if (buf[1] === "[") {
      const m = buf.match(/^\x1b\[(\d+)~/);
      if (m) {
        buf = buf.slice(m[0].length);
        const code = m[1] ?? "";
        const f = F_CSI[code];
        if (f) keys.push({ type: "f", n: f });
        else if (code === "5") keys.push({ type: "pageup" });
        else if (code === "6") keys.push({ type: "pagedown" });
        else if (code === "1" || code === "7") keys.push({ type: "home" });
        else if (code === "4" || code === "8") keys.push({ type: "end" });
        continue;
      }
      if (buf.length >= 3) {
        const t = buf[2] ?? "";
        buf = buf.slice(3);
        if (t === "A") keys.push({ type: "up" });
        else if (t === "B") keys.push({ type: "down" });
        else if (t === "C") keys.push({ type: "right" });
        else if (t === "D") keys.push({ type: "left" });
        else if (t === "H") keys.push({ type: "home" });
        else if (t === "F") keys.push({ type: "end" });
        else if (t === "Z") keys.push({ type: "tab", shift: true });
        continue;
      }
      return { keys, rest: buf };
    }

    buf = buf.slice(1);
    keys.push({ type: "escape" });
  }

  return { keys, rest: "" };
}

export type KeyDecoderOptions = {
  escTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type KeyDecoder = {
  feed: (chunk: string | Buffer) => void;
  dispose: () => void;
};

export function createKeyDecoder(onKey: (key: Key) => void, opts?: KeyDecoderOptions): KeyDecoder {
  const escTimeoutMs = opts?.escTimeoutMs ?? 40;
  const setTimer = opts?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts?.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let buf = "";
  let escTimer: unknown;
  let disposed = false;

  const clearPendingEsc = () => {
    if (escTimer !== undefined) {
      clearTimer(escTimer);
      escTimer = undefined;
    }
  };

  const flushEsc = () => {
    escTimer = undefined;
    if (!disposed && buf === "\x1b") {
      buf = "";
      onKey({ type: "escape" });
    }
  };

  const feed = (chunk: string | Buffer) => {
    if (disposed) return;
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!buf.length) return;

    clearPendingEsc();

    const { keys, rest } = parseKeys(buf);
    buf = rest;
    for (const key of keys) {
      if (disposed) return;
      onKey(key);
    }

    if (!disposed && buf === "\x1b") {
      escTimer = setTimer(flushEsc, escTimeoutMs);
    }
  };

  const dispose = () => {
    disposed = true;
    clearPendingEsc();
  };

  return { feed, dispose };
}

export function attachKeys(onKey: (key: Key) => void): () => void {
  const stdin = process.stdin;
  if (!stdin.isTTY) throw new Error("Precisa de um terminal interativo (TTY)");

  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  const decoder = createKeyDecoder(onKey);
  const onData = (chunk: string | Buffer) => {
    decoder.feed(chunk);
  };

  stdin.on("data", onData);
  return () => {
    decoder.dispose();
    stdin.off("data", onData);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
  };
}
