import { runLlmAgent } from "./llm/run.ts";
import type { LlmRole, ToolDef } from "./llm/types.ts";
import { assertBudget, usageSnapshot } from "./llm/usage.ts";
import { getUnit, unitIsDone, upsertUnit } from "./mission-state.ts";
import { ESPECIALISTAS, specialistSystem, type Especialista } from "./prompt-specialists.ts";
import { workspaceDir } from "./workspace.ts";

export type SubagentResult = {
  status: "ok" | "parcial" | "falhou";
  alterados: string[];
  resumo: string;
  pendencias: string[];
  /** true quando veio do estado (unidade já concluída com a mesma entrada). */
  reaproveitado?: boolean;
  costUsd?: number;
};

const ROLE_BY_SPECIALIST: Record<Especialista, LlmRole> = {
  "gerador-us": "geracao",
  "corretor-trecho": "corretor",
  leitor: "auditor",
};

const ROUNDS_BY_SPECIALIST: Record<Especialista, number> = {
  "gerador-us": 30,
  "corretor-trecho": 12,
  leitor: 10,
};

function coerceResult(obj: Partial<SubagentResult>): SubagentResult {
  const status = obj.status === "ok" || obj.status === "parcial" || obj.status === "falhou" ? obj.status : "parcial";
  return {
    status,
    alterados: Array.isArray(obj.alterados) ? obj.alterados.map(String) : [],
    resumo: String(obj.resumo ?? "").slice(0, 400),
    pendencias: Array.isArray(obj.pendencias) ? obj.pendencias.map(String) : [],
  };
}

/** Lê o bloco JSON final do sub-agente; tolera texto antes e cercas ```json. */
export function parseSubagentResult(text: string): SubagentResult {
  const fenced = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)].map((m) => m[1] ?? "").reverse();
  for (const raw of fenced) {
    try {
      return coerceResult(JSON.parse(raw.trim()) as Partial<SubagentResult>);
    } catch {
      /* tenta o próximo */
    }
  }
  // Sem cerca: procura, do fim para o começo, o último objeto JSON válido com "status".
  const end = text.lastIndexOf("}");
  for (let i = text.lastIndexOf("{", end); end > 0 && i >= 0; i = text.lastIndexOf("{", i - 1)) {
    try {
      const obj = JSON.parse(text.slice(i, end + 1)) as Partial<SubagentResult>;
      if (obj && typeof obj === "object" && "status" in obj) return coerceResult(obj);
    } catch {
      /* continua */
    }
    if (i === 0) break;
  }
  return {
    status: "parcial",
    alterados: [],
    resumo: text.replace(/\s+/g, " ").trim().slice(-300) || "(sub-agente terminou sem o bloco JSON)",
    pendencias: ["sub-agente não devolveu o JSON de saída"],
  };
}

/** Custo desta unidade na rodada atual (separado mesmo com sub-agentes em paralelo). */
function unitCost(unitId: string): number {
  return usageSnapshot().byUnit[unitId]?.costUsd ?? 0;
}

export async function runSubagent(opts: {
  especialista: Especialista;
  /** Id estável da unidade (ex.: gerador:US_LOGIN_001). */
  unitId: string;
  label?: string;
  briefing: string;
  /** Hash da entrada: unidade concluída com o mesmo hash é reaproveitada. */
  inputHash?: string;
  onLog: (line: string) => void;
  cwd?: string;
  maxRounds?: number;
}): Promise<SubagentResult> {
  if (opts.inputHash && unitIsDone(opts.unitId, opts.inputHash)) {
    const u = getUnit(opts.unitId);
    opts.onLog(`sub-agente ${opts.unitId}: reaproveitado (já concluído com a mesma entrada)`);
    return {
      status: "ok",
      alterados: u?.alterados ?? [],
      resumo: u?.resumo ?? "",
      pendencias: u?.pendencias ?? [],
      reaproveitado: true,
    };
  }
  assertBudget();
  const prev = getUnit(opts.unitId);
  upsertUnit(opts.unitId, {
    kind: opts.especialista,
    label: opts.label ?? opts.unitId,
    status: "rodando",
    inputHash: opts.inputHash,
    attempts: (prev?.attempts ?? 0) + 1,
  });
  opts.onLog(`▸ sub-agente ${opts.especialista} → ${opts.unitId}`);
  try {
    const out = await runLlmAgent({
      system: specialistSystem(opts.especialista),
      prompt: opts.briefing,
      cwd: opts.cwd ?? workspaceDir(),
      onLog: opts.onLog,
      role: ROLE_BY_SPECIALIST[opts.especialista],
      unit: opts.unitId,
      maxRounds: opts.maxRounds ?? ROUNDS_BY_SPECIALIST[opts.especialista],
    });
    const result = parseSubagentResult(out.text);
    result.costUsd = unitCost(opts.unitId);
    upsertUnit(opts.unitId, {
      status: result.status === "ok" ? "concluida" : result.status === "parcial" ? "parcial" : "falhou",
      resumo: result.resumo,
      alterados: result.alterados,
      pendencias: result.pendencias,
      costUsd: (prev?.costUsd ?? 0) + result.costUsd,
    });
    opts.onLog(`sub-agente ${opts.unitId}: ${result.status} — ${result.resumo.slice(0, 160)}`);
    return result;
  } catch (err) {
    upsertUnit(opts.unitId, {
      status: "falhou",
      resumo: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      costUsd: (prev?.costUsd ?? 0) + unitCost(opts.unitId),
    });
    throw err;
  }
}

/** Roda tarefas com no máximo `limit` ao mesmo tempo. Erros não param as outras; são devolvidos. */
export async function runPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const out: Array<{ ok: true; value: R } | { ok: false; error: unknown }> = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await fn(items[i]!, i) };
      } catch (error) {
        out[i] = { ok: false, error };
      }
    }
  });
  await Promise.all(workers);
  return out;
}

export function subagentConcurrency(): number {
  const n = Number((process.env.QA_SUBAGENTES_PARALELOS ?? "").trim());
  return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.floor(n)) : 2;
}

// ── ferramenta "delegar" (o agente pede um especialista) ───────────────────

export function delegarTool(): ToolDef {
  return {
    type: "function",
    function: {
      name: "delegar",
      description:
        "Entrega uma parte do trabalho a um sub-agente especialista com contexto limpo e recebe só um resumo. " +
        "Use quando a tarefa for grande ou exigir ler muitos arquivos: " +
        Object.entries(ESPECIALISTAS)
          .map(([k, v]) => `${k} = ${v.descricao}`)
          .join("; ") +
        ". Dê uma tarefa autocontida e os caminhos dos arquivos relevantes.",
      parameters: {
        type: "object",
        properties: {
          especialista: { type: "string", enum: Object.keys(ESPECIALISTAS) },
          tarefa: { type: "string", description: "O que fazer, de forma autocontida (o sub-agente não vê esta conversa)" },
          arquivos: { type: "array", items: { type: "string" }, description: "Caminhos relativos relevantes" },
        },
        required: ["especialista", "tarefa"],
      },
    },
  };
}

export function maxDelegations(): number {
  const n = Number((process.env.QA_MAX_DELEGACOES ?? "").trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4;
}

/**
 * Tratador da ferramenta delegar para uma sessão. Sub-agentes não recebem esta ferramenta
 * (só um nível), e cada sessão tem um teto de delegações.
 */
export function makeDelegationHandler(opts: { parent: string; onLog: (line: string) => void }) {
  let used = 0;
  const limit = maxDelegations();
  return async (name: string, args: Record<string, unknown>): Promise<string | undefined> => {
    if (name !== "delegar") return undefined;
    if (used >= limit) {
      return `Limite de ${limit} delegações nesta sessão atingido. Faça o restante você mesmo, de forma enxuta.`;
    }
    const esp = String(args.especialista ?? "") as Especialista;
    if (!(esp in ESPECIALISTAS)) return `Especialista desconhecido: ${esp}`;
    used += 1;
    const tarefa = String(args.tarefa ?? "").trim();
    const arquivos = Array.isArray(args.arquivos) ? args.arquivos.map(String) : [];
    const briefing = [
      `# Tarefa delegada por ${opts.parent}`,
      "",
      tarefa,
      "",
      arquivos.length ? `## Arquivos relevantes\n\n${arquivos.map((a) => `- ${a}`).join("\n")}` : "",
    ].join("\n");
    const unitId = `${opts.parent}>${esp}#${used}`;
    const result = await runSubagent({ especialista: esp, unitId, briefing, onLog: opts.onLog });
    return JSON.stringify({ status: result.status, alterados: result.alterados, resumo: result.resumo, pendencias: result.pendencias });
  };
}
