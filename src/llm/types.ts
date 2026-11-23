export type LlmProvider = "cursor" | "openai" | "anthropic" | "openrouter" | "groq" | "custom";

export type LlmModel = {
  id: string;
  displayName: string;
};

export type LlmAgentResult = {
  text: string;
  id: string;
};

/**
 * Papel do agente. Cada papel pode ter modelo próprio (LLM_MODEL_<PAPEL> no .env),
 * por exemplo modelo forte para geração e modelo barato para triagem.
 */
export type LlmRole =
  | "geracao"
  | "triagem"
  | "corretor"
  | "logica"
  | "massa"
  | "aprofundar"
  | "auditor"
  | "geral";

/** Definição de ferramenta no formato function-calling (OpenAI), convertida para cada provedor. */
export type ToolDef = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type LlmAgentOpts = {
  system: string;
  prompt: string;
  cwd: string;
  onLog: (line: string) => void;
  enableDiscordTool?: boolean;
  /** Papel do agente: escolhe o modelo e rotula o custo. Padrão "geral". */
  role?: LlmRole;
  /** Unidade de trabalho / sub-agente (para o livro-caixa de custo). */
  unit?: string;
  /** Limite de voltas de ferramenta (padrão 48). */
  maxRounds?: number;
  /** Ferramentas extras (ex.: delegar). */
  extraTools?: ToolDef[];
  /** Tratador das ferramentas extras. Devolve undefined se não for dele. */
  toolHandler?: (name: string, args: Record<string, unknown>) => Promise<string | undefined>;
};
