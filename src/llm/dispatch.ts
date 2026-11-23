import { capToolResult, fileTools, notifyTool, runTool } from "./tools.ts";
import type { LlmAgentOpts, ToolDef } from "./types.ts";

/** Ferramentas oferecidas ao agente nesta sessão (ordem estável: ajuda o cache de prompt). */
export function agentTools(opts: LlmAgentOpts): ToolDef[] {
  return [...fileTools, ...(opts.enableDiscordTool ? [notifyTool()] : []), ...(opts.extraTools ?? [])];
}

/** Executa a ferramenta: primeiro o tratador extra (ex.: delegar), depois as de arquivo. */
export async function dispatchTool(
  opts: LlmAgentOpts,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (opts.toolHandler) {
    try {
      const handled = await opts.toolHandler(name, args);
      if (handled !== undefined) return capToolResult(handled);
    } catch (err) {
      return `ERRO_FERRAMENTA: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return runTool(opts.cwd, name, args);
}

export function maxRounds(opts: LlmAgentOpts): number {
  return Math.max(1, Math.min(100, opts.maxRounds ?? 48));
}

/** Uma linha curta do que a ferramenta recebeu, para o feed (sem despejar conteúdo). */
export function toolDetail(args: Record<string, unknown>): string {
  const path = String(args.path ?? "");
  if (path) {
    const extra = [args.offset ? `offset=${args.offset}` : "", args.pointer ? `pointer=${args.pointer}` : "", args.where ? `where=${args.where}` : ""]
      .filter(Boolean)
      .join(" ");
    return extra ? `${path} ${extra}` : path;
  }
  if (args.especialista) return `${args.especialista}: ${String(args.tarefa ?? "").slice(0, 80)}`;
  return JSON.stringify(args).slice(0, 100);
}
