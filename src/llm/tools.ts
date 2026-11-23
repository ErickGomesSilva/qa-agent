import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sendWebhookNotify, webhookConfigured } from "../webhook.ts";
import type { ToolDef } from "./types.ts";

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

/**
 * Limites de tamanho: tudo que a ferramenta devolve fica no histórico do agente
 * e é reenviado a cada volta. Resultados grandes são o maior custo escondido.
 */
export const READ_DEFAULT_LINES = 300;
export const READ_MAX_CHARS = 24_000;
export const TOOL_RESULT_MAX_CHARS = 24_000;
const JSON_MAX_ITEMS = 60;

function inside(cwd: string, requested: string): string {
  const root = resolve(cwd);
  const full = resolve(root, requested);
  const rel = relative(root, full);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`caminho fora do workspace: ${requested}`);
  }
  return full;
}

export const fileTools: ToolDef[] = [
  {
    type: "function" as const,
    function: {
      name: "list_dir",
      description: "Lista arquivos e pastas de um diretorio relativo ao workspace",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Caminho relativo, ex. requisitos" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description:
        `Le um arquivo de texto do workspace com numero de linha (o prefixo "N<tab>" nao faz parte do arquivo). ` +
        `Devolve no maximo ${READ_DEFAULT_LINES} linhas por chamada; ` +
        "use offset/limit para ler outro trecho. Para JSON grande (ROTEIRO.json, MAPA-PERFIL.json) prefira read_json.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number", description: "Primeira linha (1 = inicio)" },
          limit: { type: "number", description: `Quantidade de linhas (padrao ${READ_DEFAULT_LINES})` },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_json",
      description:
        "Le só a parte necessaria de um JSON. `pointer` navega (ex. linhas, perfis/0/rotas). " +
        "`where` filtra itens de um array por campo=valor (ex. us=US_LOGIN_001). Devolve no maximo " +
        `${JSON_MAX_ITEMS} itens.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          pointer: { type: "string", description: "Caminho separado por /, ex. linhas" },
          where: { type: "string", description: "Filtro campo=valor para arrays, ex. us=US_LOGIN_001" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Cria ou sobrescreve um arquivo de texto inteiro. Para mudar um trecho de arquivo existente use edit_file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description:
        "Troca um trecho exato de um arquivo existente (old_string → new_string). old_string precisa aparecer uma unica vez. " +
        "Prefira esta ferramenta para corrigir locator/assert: é muito mais barata que reescrever o arquivo.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
];

export function notifyTool(): ToolDef {
  return {
    type: "function" as const,
    function: {
      name: "notify_channel",
      description:
        "Envia parecer PRODUTO ao canal (Discord, Slack, Teams ou webhook). So use depois de gravar PENDENTE.md e se a classe for PRODUTO.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string" },
          us: { type: "string" },
          ca: { type: "string" },
        },
        required: ["content"],
      },
    },
  };
}

/** @deprecated */
export function discordTool() {
  return notifyTool();
}

/** Corta resultado grande e diz ao agente como pedir o resto. */
export function capToolResult(result: string, max = TOOL_RESULT_MAX_CHARS): string {
  if (result.length <= max) return result;
  return (
    result.slice(0, max) +
    `\n…[truncado: ${result.length - max} caracteres omitidos. Leia um trecho menor com offset/limit ou read_json.]`
  );
}

export async function runTool(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    return capToolResult(await runToolInner(cwd, name, args));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return (
      `ERRO_FERRAMENTA: ${msg}\n` +
      "Se for path fora do workspace, use apenas caminhos relativos (ex. scripts/falhas/ULTIMA-FALHA.log). " +
      "Classifique AMBIENTE se o bloqueio impedir a análise — não invente PRODUTO."
    );
  }
}

export function readFileSlice(file: string, offset?: number, limit?: number): string {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const start = Math.max(1, Math.floor(Number(offset) || 1));
  const count = Math.max(1, Math.floor(Number(limit) || READ_DEFAULT_LINES));
  const slice = lines.slice(start - 1, start - 1 + count);
  let out = slice.map((l, i) => `${start + i}\t${l}`).join("\n");
  if (out.length > READ_MAX_CHARS) out = out.slice(0, READ_MAX_CHARS) + "\n…[linha(s) longas truncadas]";
  const end = start - 1 + slice.length;
  if (end < lines.length) {
    out += `\n…[mostrando linhas ${start}-${end} de ${lines.length}. Use offset=${end + 1} para continuar.]`;
  }
  return out;
}

export function selectJson(raw: unknown, pointer?: string, where?: string): string {
  let node: unknown = raw;
  for (const part of String(pointer ?? "").split("/").filter(Boolean)) {
    if (node && typeof node === "object") node = (node as Record<string, unknown>)[part];
    else return `(pointer "${pointer}" não encontrado)`;
  }
  if (node === undefined) return `(pointer "${pointer}" não encontrado)`;
  if (where && Array.isArray(node)) {
    const eq = where.indexOf("=");
    const field = eq > 0 ? where.slice(0, eq).trim() : "";
    const value = eq > 0 ? where.slice(eq + 1).trim() : "";
    if (field) node = node.filter((item) => String((item as Record<string, unknown>)?.[field] ?? "") === value);
  }
  if (Array.isArray(node)) {
    const total = node.length;
    const shown = node.slice(0, JSON_MAX_ITEMS);
    const body = JSON.stringify(shown, null, 1);
    return total > shown.length
      ? `${body}\n…[${total - shown.length} item(ns) omitidos de ${total}; use where= para filtrar]`
      : body;
  }
  if (node && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    const text = JSON.stringify(obj, null, 1);
    if (text.length <= READ_MAX_CHARS) return text;
    const keys = Object.keys(obj).map((k) => {
      const v = obj[k];
      const kind = Array.isArray(v) ? `array(${v.length})` : typeof v;
      return `${k}: ${kind}`;
    });
    return `(objeto grande — chaves)\n${keys.join("\n")}\nUse pointer=<chave> para descer.`;
  }
  return JSON.stringify(node);
}

export function editFileContent(content: string, oldStr: string, newStr: string): string {
  if (!oldStr) throw new Error("old_string vazio");
  const first = content.indexOf(oldStr);
  if (first < 0) throw new Error("old_string não encontrado no arquivo (confira espaços e quebras de linha)");
  if (content.indexOf(oldStr, first + oldStr.length) >= 0) {
    throw new Error("old_string aparece mais de uma vez; inclua mais contexto para ficar único");
  }
  return content.slice(0, first) + newStr + content.slice(first + oldStr.length);
}

async function runToolInner(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (name === "list_dir") {
    const dir = inside(cwd, String(args.path ?? "."));
    if (!existsSync(dir)) return "(nao existe)";
    return readdirSync(dir)
      .map((n) => {
        const st = statSync(join(dir, n));
        return `${st.isDirectory() ? "d" : "f"} ${n}`;
      })
      .join("\n");
  }
  if (name === "read_file") {
    const file = inside(cwd, String(args.path ?? ""));
    if (!existsSync(file)) return "(arquivo nao encontrado)";
    return readFileSlice(file, args.offset as number | undefined, args.limit as number | undefined);
  }
  if (name === "read_json") {
    const file = inside(cwd, String(args.path ?? ""));
    if (!existsSync(file)) return "(arquivo nao encontrado)";
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return "(arquivo não é JSON válido — use read_file)";
    }
    return selectJson(parsed, args.pointer as string | undefined, args.where as string | undefined);
  }
  if (name === "write_file") {
    const file = inside(cwd, String(args.path ?? ""));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, String(args.content ?? ""), "utf8");
    return `gravado ${relative(cwd, file)}`;
  }
  if (name === "edit_file") {
    const file = inside(cwd, String(args.path ?? ""));
    if (!existsSync(file)) return "(arquivo nao encontrado — use write_file para criar)";
    const next = editFileContent(
      readFileSync(file, "utf8"),
      String(args.old_string ?? ""),
      String(args.new_string ?? ""),
    );
    writeFileSync(file, next, "utf8");
    return `editado ${relative(cwd, file)}`;
  }
  if (name === "notify_channel" || name === "discord_notify") {
    if (!webhookConfigured()) return "Webhook nao configurado";
    try {
      await sendWebhookNotify({
        content: String(args.content ?? ""),
        us: args.us ? String(args.us) : undefined,
        ca: args.ca ? String(args.ca) : undefined,
      });
      return "enviado";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return `ferramenta desconhecida: ${name}`;
}
