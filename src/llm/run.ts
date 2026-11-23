import { config } from "../config.ts";
import { wrapAgentOnLog, beginAgentSession, endAgentSession } from "../agent-telemetry.ts";
import { runCursorAgent, listCursorModels } from "./cursor.ts";
import { listAnthropicModels, runAnthropicAgent } from "./anthropic.ts";
import { listOpenAiModels, runOpenAiAgent } from "./openai.ts";
import { defaultBaseUrl, isOpenAiCompatible } from "./presets.ts";
import type { LlmAgentOpts, LlmAgentResult, LlmModel, LlmProvider, LlmRole } from "./types.ts";
import { LLM_PRESETS } from "./presets.ts";

export function llmApiKey(): string {
  return (config.llmApiKey || config.cursorApiKey).trim();
}

/**
 * Modelo do papel: LLM_MODEL_<PAPEL> (ex.: LLM_MODEL_TRIAGEM=claude-haiku-5-5) ou o modelo da F2.
 * Papéis "baratos" (triagem, corretor, massa, auditor) também aceitam LLM_MODEL_BARATO.
 */
export function llmModel(role?: LlmRole): string {
  const base = (config.llmModel || config.cursorModel).trim();
  if (!role || role === "geral") return base;
  const specific = (process.env[`LLM_MODEL_${role.toUpperCase()}`] ?? "").trim();
  if (specific) return specific;
  const cheapRoles: LlmRole[] = ["triagem", "corretor", "massa", "auditor"];
  const cheap = (process.env.LLM_MODEL_BARATO ?? "").trim();
  if (cheap && cheapRoles.includes(role)) return cheap;
  return base;
}

/**
 * URL base efetiva. Se o LLM_BASE_URL salvo for o padrão de OUTRO provedor
 * (ex.: sobrou https://api.openai.com/v1 e o provedor agora é Claude), usa o do provedor atual.
 */
export function resolveBaseUrl(provider: LlmProvider, saved: string, explicit?: string): string {
  const own = defaultBaseUrl(provider);
  const url = (explicit || saved || "").trim().replace(/\/$/, "");
  if (!url) return own;
  const foreign = LLM_PRESETS.some(
    (p) => p.id !== provider && p.id !== "custom" && p.baseUrl && p.baseUrl.replace(/\/$/, "") === url,
  );
  if (foreign && provider !== "custom" && own) return own;
  return url;
}

function resolvedBase(explicit?: string): string {
  return resolveBaseUrl(config.llmProvider, config.llmBaseUrl, explicit);
}

export async function listLlmModels(): Promise<LlmModel[]> {
  const key = llmApiKey();
  if (!key) throw new Error("Configure a API key na aba F1");
  if (config.llmProvider === "cursor") return listCursorModels(key);
  if (config.llmProvider === "anthropic") return listAnthropicModels(key, resolvedBase());
  return listOpenAiModels(key, resolvedBase());
}

export async function runLlmAgent(opts: LlmAgentOpts): Promise<LlmAgentResult> {
  const key = llmApiKey();
  const model = llmModel(opts.role);
  if (!key) throw new Error("API key ausente (F1)");
  if (!model) throw new Error("Modelo ausente (F2)");
  const onLog = wrapAgentOnLog(opts.onLog);
  beginAgentSession({ provider: config.llmProvider, model });
  onLog(`provedor=${config.llmProvider} model=${model}${opts.role ? ` papel=${opts.role}` : ""}${opts.unit ? ` unidade=${opts.unit}` : ""}`);
  const next = { ...opts, onLog };
  try {
    if (config.llmProvider === "cursor") return await runCursorAgent(key, model, next);
    if (config.llmProvider === "anthropic") {
      return await runAnthropicAgent(key, resolvedBase(), model, next);
    }
    if (isOpenAiCompatible(config.llmProvider)) {
      return await runOpenAiAgent(key, resolvedBase(), model, next);
    }
    return await runCursorAgent(key, model, next);
  } finally {
    endAgentSession();
  }
}

export async function validateLlmAuth(opts: {
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
}): Promise<LlmModel[]> {
  if (!opts.apiKey.trim()) throw new Error("Cole a API key");
  const key = opts.apiKey.trim();
  const base = opts.baseUrl.trim() || defaultBaseUrl(opts.provider);
  if (opts.provider === "cursor") return listCursorModels(key);
  if (opts.provider === "anthropic") return listAnthropicModels(key, base);
  return listOpenAiModels(key, base);
}
