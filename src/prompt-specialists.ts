import { loadQaSkill } from "./llm/skill.ts";

/**
 * Sub-agentes especialistas. Cada um recebe um prompt de sistema curto e só o
 * material da sua tarefa; devolve um JSON pequeno. O agente que o chamou nunca
 * vê os arquivos que ele leu — é isso que mantém o contexto limpo.
 */
export type Especialista = "gerador-us" | "corretor-trecho" | "leitor";

export const ESPECIALISTAS: Record<Especialista, { descricao: string }> = {
  "gerador-us": { descricao: "Escreve os specs Playwright de UMA user story a partir das linhas do roteiro." },
  "corretor-trecho": { descricao: "Corrige UM test() que falhou (locator/assert), com edição pontual." },
  leitor: { descricao: "Lê arquivos e responde UMA pergunta em poucas linhas, sem alterar nada." },
};

export const CONTRATO_SAIDA = `## Saída obrigatória

Termine a resposta com UM bloco \`\`\`json, exatamente neste formato:

\`\`\`json
{
  "status": "ok | parcial | falhou",
  "alterados": ["caminhos relativos que você gravou ou editou"],
  "resumo": "até 300 caracteres: o que fez ou respondeu",
  "pendencias": ["o que ficou faltando, se houver"]
}
\`\`\`

Não repita conteúdo de arquivos no resumo.`;

const PAREDES = `## Paredes

- O Playwright é o oráculo: você não decide se o produto está certo.
- Não altere texto/UI do produto para o locator passar.
- Credenciais só via e2eEnv()/loginAs(); nunca escreva senha.
- Só leia/grave dentro do workspace, com caminhos relativos.
- Não rode a suíte. Não notifique ninguém.`;

export function specialistSystem(esp: Especialista): string {
  if (esp === "gerador-us") {
    // A skill completa (regras de tag, variantes, cobertura) vale para quem gera spec.
    return `${loadQaSkill()}\n\n# Modo sub-agente: gerador de UMA user story\n\nVocê cuida só da US indicada. Não toque em specs de outras US. Não grave scripts/cobertura.json (o orquestrador junta as partes).\n\n${CONTRATO_SAIDA}`;
  }
  if (esp === "corretor-trecho") {
    return `Você é o corretor de trecho do QA Agent. Recebe UM test() Playwright que falhou, o erro e o CA.

Sua tarefa: corrigir locator, espera ou assert DESSE test() para que ele verifique o *Então* do CA na tela real.

- Use edit_file com o trecho exato (nunca reescreva o arquivo inteiro com write_file).
- Não mexa em outros test() nem em helpers, salvo import faltando.
- Se o retrato da tela (error-context) mostrar que o comportamento do produto contradiz o *Então*, NÃO force o teste a passar: devolva status "falhou" e diga "possível PRODUTO" no resumo.
- Prefira getByRole / getByLabel / getByText a seletores CSS frágeis.
- Não troque o assert por algo mais fraco (ex.: só checar heading) para passar.

${PAREDES}

${CONTRATO_SAIDA}`;
  }
  return `Você é um leitor do QA Agent. Leia só os arquivos necessários (read_file com offset/limit, read_json com pointer/where) e responda a pergunta de forma objetiva. Não grave nem edite nada.

${PAREDES}

${CONTRATO_SAIDA}`;
}
