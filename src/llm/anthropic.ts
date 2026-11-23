import type { LlmAgentOpts, LlmAgentResult, LlmModel } from "./types.ts";
import { agentTools, dispatchTool, maxRounds, toolDetail } from "./dispatch.ts";
import { assertBudget, recordUsage } from "./usage.ts";

const ANTHROPIC_VERSION = "2023-06-01";

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
}

export function normalizeAnthropicBase(url: string): string {
  let u = url.trim().replace(/\/$/, "");
  if (!u) u = "https://api.anthropic.com/v1";
  if (!/\/v\d+$/i.test(u)) u += "/v1";
  return u;
}

export async function listAnthropicModels(apiKey: string, baseUrl: string): Promise<LlmModel[]> {
  const base = normalizeAnthropicBase(baseUrl);
  const res = await fetch(`${base}/models?limit=100`, { headers: anthropicHeaders(apiKey) });
  if (!res.ok) {
    const text = await res.text();
    const hint =
      res.status === 404
        ? ` (confira a URL base: o correto é https://api.anthropic.com/v1 — com o número 1)`
        : res.status === 401
          ? " (chave recusada: confira se é uma chave da Anthropic e se o provedor na F1 é Claude, não Custom)"
          : "";
    throw new Error(`GET ${base}/models HTTP ${res.status}${hint}: ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
  const models = (json.data ?? [])
    .map((m) => ({ id: m.id ?? "", displayName: m.display_name || m.id || "" }))
    .filter((m) => m.id);
  if (!models.length) throw new Error("A API Anthropic nao devolveu modelos. Confira a chave.");
  return models;
}

type CacheControl = { type: "ephemeral" };

type AnthTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControl;
};

/** Ferramentas em ordem estável; a última leva o marcador de cache (cacheia tools + nada mais). */
export function toAnthropicTools(opts: LlmAgentOpts): AnthTool[] {
  const tools: AnthTool[] = agentTools(opts).map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
  const last = tools[tools.length - 1];
  if (last) last.cache_control = { type: "ephemeral" };
  return tools;
}

type AnthContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }
  | { type: string; [k: string]: unknown };

type AnthUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
};

/**
 * Corpo do POST /v1/messages.
 * - system e tools com cache_control: o prefixo fixo (skill + ferramentas) é cobrado ~10% nas voltas seguintes.
 * - cache_control no topo: cacheia automaticamente o histórico até a última mensagem.
 * - sem temperature: os modelos atuais recusam parâmetros de amostragem (HTTP 400).
 */
export function buildAnthropicBody(
  model: string,
  opts: LlmAgentOpts,
  tools: AnthTool[],
  messages: Array<{ role: "user" | "assistant"; content: AnthContent[] | string }>,
): Record<string, unknown> {
  return {
    model,
    max_tokens: 16000,
    cache_control: { type: "ephemeral" },
    system: [{ type: "text", text: opts.system, cache_control: { type: "ephemeral" } }],
    messages,
    tools,
  };
}

export async function runAnthropicAgent(
  apiKey: string,
  baseUrl: string,
  model: string,
  opts: LlmAgentOpts,
): Promise<LlmAgentResult> {
  const base = normalizeAnthropicBase(baseUrl);
  const tools = toAnthropicTools(opts);
  const messages: Array<{ role: "user" | "assistant"; content: AnthContent[] | string }> = [
    { role: "user", content: opts.prompt },
  ];

  let lastText = "";
  const rounds = maxRounds(opts);
  for (let i = 0; i < rounds; i++) {
    assertBudget();
    opts.onLog(`LLM claude round=${i + 1} model=${model}`);
    const res = await fetch(`${base}/messages`, {
      method: "POST",
      headers: anthropicHeaders(apiKey),
      body: JSON.stringify(buildAnthropicBody(model, opts, tools, messages)),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`messages HTTP ${res.status}: ${text.slice(0, 400)}`);
    }
    const json = (await res.json()) as {
      id?: string;
      stop_reason?: string;
      content?: AnthContent[];
      usage?: AnthUsage;
    };
    const u = json.usage ?? {};
    recordUsage({
      role: opts.role ?? "geral",
      unit: opts.unit,
      model,
      provider: "anthropic",
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    });
    if (json.stop_reason === "refusal") {
      throw new Error("Run do agente falhou: o modelo recusou a solicitação (stop_reason=refusal)");
    }

    // Blocos devolvidos sem alteração (inclui thinking, que precisa voltar intacto).
    const blocks = json.content ?? [];
    messages.push({ role: "assistant", content: blocks });

    const toolUses = blocks.filter(
      (b): b is Extract<AnthContent, { type: "tool_use" }> => b.type === "tool_use" && "id" in b,
    );
    for (const b of blocks) {
      if (b.type === "text" && typeof b.text === "string" && b.text) {
        lastText += b.text;
        const snippet = b.text.slice(0, 400).replace(/\s+/g, " ");
        if (snippet) opts.onLog(`agente▸ ${snippet}`);
      }
    }

    if (!toolUses.length) {
      if (json.stop_reason === "max_tokens") opts.onLog("aviso: resposta cortada por max_tokens");
      return { text: lastText, id: json.id ?? `anthropic-${Date.now()}` };
    }

    const results: AnthContent[] = [];
    for (const call of toolUses) {
      const input = call.input ?? {};
      opts.onLog(`tool ${call.name} ${toolDetail(input)}`);
      const result = await dispatchTool(opts, call.name, input);
      opts.onLog(`tool ${call.name} → ${result.slice(0, 160).replace(/\s+/g, " ")}`);
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: result,
        ...(result.startsWith("ERRO_FERRAMENTA") ? { is_error: true } : {}),
      });
    }
    // Todos os resultados numa única mensagem (mantém chamadas paralelas).
    messages.push({ role: "user", content: results });
  }
  throw new Error("Agente Claude atingiu o limite de voltas de ferramenta");
}
