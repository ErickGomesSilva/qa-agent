import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Extrai do arquivo de spec só o test() que falhou, para o corretor de trecho
 * trabalhar com um pedaço pequeno em vez do arquivo inteiro.
 */
export type TestBlock = { start: number; end: number; text: string; line: number };

function titleTokens(title: string): string[] {
  const us = title.match(/US_[A-Z0-9_]+/)?.[0];
  const ca = title.match(/\bCA\d+\b/)?.[0];
  const variante = title.match(/variante:[a-z]+/i)?.[0];
  return [us, ca, variante].filter((t): t is string => Boolean(t));
}

/** Acha o fim do test(...) contando parênteses, ignorando strings, template literals e comentários. */
function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i + 2);
      if (i < 0) return -1;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i += 1; i < src.length && src[i] !== ch; i++) if (src[i] === "\\") i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractTestBlock(src: string, title: string): TestBlock | undefined {
  const tokens = titleTokens(title);
  if (!tokens.length) return undefined;
  const re = /\btest(?:\.(?:only|skip|fixme|fail))?\s*\(/g;
  let best: { start: number; open: number; score: number } | undefined;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const open = m.index + m[0].length - 1;
    // Só o título (primeira linha), para não casar com o test() seguinte.
    const lines = src.slice(open, open + 300).split("\n");
    const head = /["'`]/.test(lines[0] ?? "") ? (lines[0] ?? "") : lines.slice(0, 2).join("\n");
    const score = tokens.filter((t) => head.includes(t)).length;
    if (score === tokens.length || (score > 0 && (!best || score > best.score))) {
      best = { start: m.index, open, score };
      if (score === tokens.length) break;
    }
  }
  if (!best) return undefined;
  const close = matchParen(src, best.open);
  if (close < 0) return undefined;
  let end = close + 1;
  if (src[end] === ";") end += 1;
  return {
    start: best.start,
    end,
    text: src.slice(best.start, end),
    line: src.slice(0, best.start).split("\n").length,
  };
}

/**
 * Retrato da tela na falha: o Playwright grava `error-context.md` (snapshot ARIA)
 * em test-results/. Devolve o mais recente que pareça ser deste caso.
 */
export function findErrorContext(e2eDir: string, title: string): string | undefined {
  const root = join(e2eDir, "test-results");
  if (!existsSync(root)) return undefined;
  const tokens = titleTokens(title).map((t) => t.toLowerCase().replace(/_/g, "-"));
  let best: { path: string; mtime: number; score: number } | undefined;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full, depth + 1);
      else if (name === "error-context.md") {
        const folder = relative(root, dir).toLowerCase().replace(/_/g, "-");
        const score = tokens.filter((t) => folder.includes(t)).length;
        if (!best || score > best.score || (score === best.score && st.mtimeMs > best.mtime)) {
          best = { path: full, mtime: st.mtimeMs, score };
        }
      }
    }
  };
  try {
    walk(root, 0);
  } catch {
    return undefined;
  }
  if (!best || (tokens.length && best.score === 0)) return undefined;
  return best.path;
}
