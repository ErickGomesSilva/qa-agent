import type { PlaywrightFailure, TriageClass } from "./types.ts";

/**
 * Pré-triagem sem LLM. Classifica só o que é óbvio pela mensagem de erro e
 * devolve undefined no resto (aí vai para o agente). Ser conservador aqui é
 * proposital: um falso AMBIENTE esconde bug; por isso nunca devolve PRODUTO.
 */
export type PreTriage = {
  classe: Extract<TriageClass, "AMBIENTE" | "MASSA">;
  motivo: string;
  regra: string;
};

const RULES: Array<{ regra: string; classe: PreTriage["classe"]; re: RegExp; motivo: string }> = [
  {
    regra: "rede-recusada",
    classe: "AMBIENTE",
    re: /net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_TIMED_OUT|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|CERT_[A-Z_]+|SSL_[A-Z_]+|TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED)/i,
    motivo: "A aplicação não respondeu (rede, DNS, certificado ou proxy). Confira a URL da F4, VPN e se o ambiente está no ar.",
  },
  {
    regra: "rede-node",
    classe: "AMBIENTE",
    re: /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT)\b/,
    motivo: "Falha de rede ao falar com a aplicação ou API. Confira a URL, VPN e firewall.",
  },
  {
    regra: "navegador-ausente",
    classe: "AMBIENTE",
    re: /Executable doesn't exist|browserType\.launch|Failed to launch|Host system is missing dependencies/i,
    motivo: "O Chromium do Playwright não abriu. Rode `npx playwright install chromium` na pasta do QA Agent.",
  },
  {
    regra: "servidor-5xx-navegacao",
    classe: "AMBIENTE",
    re: /page\.goto: .*(?:502|503|504)\b|Bad Gateway|Service Unavailable|Gateway Time-?out/i,
    motivo: "O servidor respondeu 502/503/504 na navegação: ambiente instável ou fora do ar.",
  },
  {
    regra: "credencial-env-ausente",
    classe: "MASSA",
    re: /E2E_(LOGIN|SENHA|USER_[A-Z0-9_]+|ACCESS_\d+_[A-Z]+)\b.*(ausente|não definid|nao definid|undefined|missing|vazi)/i,
    motivo: "Falta credencial de teste para este perfil (variável E2E_* vazia). Cadastre o login na F5.",
  },
  {
    regra: "massa-ausente",
    classe: "MASSA",
    re: /massa (ausente|não encontrada|nao encontrada)|getMassa\(.*\) (?:sem|não) /i,
    motivo: "Falta dado de teste em scripts/massa/dados.json para este caso.",
  },
];

export function preTriage(failure: PlaywrightFailure | undefined): PreTriage | undefined {
  const text = failure?.error ?? "";
  if (!text.trim()) return undefined;
  for (const r of RULES) {
    if (r.re.test(text)) return { classe: r.classe, motivo: r.motivo, regra: r.regra };
  }
  return undefined;
}

/**
 * Assinatura estável do erro (sem números, ids, tempos e URLs variáveis), usada para
 * reaproveitar a classificação de falhas iguais sem chamar o LLM de novo.
 */
export function errorSignature(failure: PlaywrightFailure | undefined): string {
  const first = (failure?.error ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" | ");
  return first
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/https?:\/\/[^\s'"]+/g, "<url>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
    .replace(/\d+(\.\d+)?\s*ms\b/g, "<t>")
    .replace(/\d+/g, "<n>")
    .slice(0, 240);
}
