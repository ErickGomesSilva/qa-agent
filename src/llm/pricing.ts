/**
 * Tabela de preço (USD por 1M tokens) para ESTIMAR custo.
 * É estimativa: confira a página de preços do provedor. Sobrescreva com
 * LLM_PRICE_INPUT / LLM_PRICE_OUTPUT / LLM_PRICE_CACHE_READ (USD por 1M) no .env.
 */
export type ModelPrice = {
  input: number;
  output: number;
  /** Leitura de cache. Ausente = 10% do input. */
  cacheRead?: number;
  /** Escrita de cache. Ausente = 125% do input. */
  cacheWrite?: number;
};

/** Prefixos em ordem: o primeiro que casar vence. */
const TABLE: Array<[RegExp, ModelPrice]> = [
  [/claude-fable-5-2|claude-mythos-5-2/i, { input: 8, output: 40, cacheRead: 0.2 }],
  [/claude-fable-5|claude-mythos-5/i, { input: 10, output: 50 }],
  [/claude-opus-5-5/i, { input: 4, output: 20, cacheRead: 0.2 }],
  [/claude-opus/i, { input: 5, output: 25 }],
  [/claude-sonnet-5-5/i, { input: 2, output: 10, cacheRead: 0.1 }],
  [/claude-sonnet-5/i, { input: 2, output: 10 }],
  [/claude-sonnet/i, { input: 3, output: 15 }],
  [/claude-haiku-5-5/i, { input: 0.1, output: 0.5 }],
  [/claude-haiku/i, { input: 1, output: 5 }],
];

function envNum(name: string): number | undefined {
  const raw = (process.env[name] ?? "").trim();
  if (!raw) return undefined;
  const n = Number(raw.replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function priceFor(model: string): ModelPrice | undefined {
  const input = envNum("LLM_PRICE_INPUT");
  const output = envNum("LLM_PRICE_OUTPUT");
  if (input !== undefined && output !== undefined) {
    return { input, output, cacheRead: envNum("LLM_PRICE_CACHE_READ") };
  }
  for (const [re, price] of TABLE) {
    if (re.test(model)) return price;
  }
  return undefined;
}

export type TokenUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** Custo estimado em USD, ou undefined se o modelo não tem preço conhecido. */
export function estimateCost(model: string, u: TokenUsage): number | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  const cacheWrite = p.cacheWrite ?? p.input * 1.25;
  return (
    (u.input * p.input + u.output * p.output + u.cacheRead * cacheRead + u.cacheWrite * cacheWrite) /
    1_000_000
  );
}
