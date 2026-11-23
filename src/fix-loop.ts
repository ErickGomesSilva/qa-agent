import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { listRequirementCases } from "./req-sync.ts";
import { runPlaywright } from "./playwright-runner.ts";
import { preTriage } from "./pre-triage.ts";
import { runSubagent } from "./subagents.ts";
import { extractTestBlock, findErrorContext } from "./test-block.ts";
import type { PlaywrightFailure, PlaywrightOutcome } from "./types.ts";
import { requisitosDestDir, workspaceDir } from "./workspace.ts";

/**
 * Ciclo do corretor de trecho, depois que a triagem disse TESTE:
 * 1. reexecuta SÓ aquele caso (grep) em vez da suíte inteira;
 * 2. se ainda falha, um sub-agente corretor recebe só o test(), o erro e o retrato da tela;
 * 3. repete até o limite; aí o caso vai para a quarentena.
 */
export type FixOutcome =
  | { kind: "passou"; tentativas: number }
  | { kind: "falhou"; tentativas: number; motivo: string }
  | { kind: "possivel-produto"; tentativas: number; motivo: string }
  | { kind: "regra"; tentativas: number; classe: "AMBIENTE" | "MASSA"; motivo: string };

export type RunCase = (subdir: string) => Promise<PlaywrightOutcome>;

export function resolveSpecPath(e2eDir: string, file: string | undefined): string | undefined {
  if (!file) return undefined;
  const candidates = isAbsolute(file) ? [file] : [join(e2eDir, file), join(e2eDir, "tests", file)];
  return candidates.find((p) => existsSync(p));
}

function caText(title: string): string {
  const us = title.match(/US_[A-Z0-9_]+/)?.[0];
  const ca = title.match(/\bCA\d+\b/)?.[0];
  if (!us || !ca) return "";
  const rec = listRequirementCases(requisitosDestDir()).find((c) => c.us === us && c.ca === ca);
  return rec ? rec.bloco.trim().slice(0, 1500) : "";
}

export function buildCorretorBriefing(opts: {
  failure: PlaywrightFailure;
  specRel: string;
  block: { text: string; line: number } | undefined;
  errorContextRel?: string;
  ca: string;
  tentativa: number;
}): string {
  const block = opts.block
    ? `Trecho (linha ${opts.block.line} de \`${opts.specRel}\`):\n\n\`\`\`ts\n${opts.block.text.slice(0, 6000)}\n\`\`\``
    : `Não consegui isolar o test(); leia \`${opts.specRel}\` com read_file (offset/limit) e ache "${opts.failure.title}".`;
  return `# Corrigir um test() que falhou (tentativa ${opts.tentativa})

Teste: ${opts.failure.title}
Arquivo: ${opts.specRel}

${block}

## Erro do Playwright

\`\`\`
${opts.failure.error.slice(0, 5000)}
\`\`\`

## Critério de aceite

${opts.ca || "(CA não encontrado; use o título do teste)"}

## Retrato da tela na falha

${opts.errorContextRel ? `Leia \`${opts.errorContextRel}\` (snapshot ARIA da página quando falhou) antes de trocar locator.` : "(sem error-context.md disponível)"}

Corrija só este test() com edit_file. O orquestrador vai reexecutar só este caso.`;
}

export async function verifyAndFixCase(opts: {
  failure: PlaywrightFailure;
  e2eDir: string;
  limit: number;
  runCase: RunCase;
  onLog: (line: string) => void;
  shouldAbort?: () => boolean;
}): Promise<FixOutcome> {
  const grep = opts.failure.grepHint;
  if (!grep) return { kind: "falhou", tentativas: 0, motivo: "sem grep para isolar o caso" };
  let failure = opts.failure;
  for (let tentativa = 1; tentativa <= opts.limit; tentativa++) {
    if (opts.shouldAbort?.()) return { kind: "falhou", tentativas: tentativa - 1, motivo: "pausa" };
    opts.onLog(`▸ reexecutando só o caso ${grep} (tentativa ${tentativa}/${opts.limit})`);
    const pw = await opts.runCase(`caso-${tentativa}`);
    const ran = pw.stats.expected + pw.stats.unexpected > 0;
    if (pw.passed && ran) {
      opts.onLog(`caso ${grep}: passou após a correção`);
      return { kind: "passou", tentativas: tentativa };
    }
    if (!ran) return { kind: "falhou", tentativas: tentativa, motivo: "o grep não encontrou o teste" };
    failure = pw.failures[0] ?? failure;
    const rule = preTriage(failure);
    if (rule) return { kind: "regra", tentativas: tentativa, classe: rule.classe, motivo: rule.motivo };
    if (tentativa === opts.limit) break;

    const specAbs = resolveSpecPath(opts.e2eDir, failure.file ?? opts.failure.file);
    const ws = workspaceDir();
    const specRel = specAbs ? relative(ws, specAbs).replace(/\\/g, "/") : (failure.file ?? "scripts/tests");
    const block = specAbs ? extractTestBlock(readFileSync(specAbs, "utf8"), failure.title) : undefined;
    const ctx = findErrorContext(opts.e2eDir, failure.title);
    const result = await runSubagent({
      especialista: "corretor-trecho",
      unitId: `corretor:${grep}`,
      label: `Corrigir ${grep}`,
      briefing: buildCorretorBriefing({
        failure,
        specRel,
        block,
        errorContextRel: ctx ? relative(ws, ctx).replace(/\\/g, "/") : undefined,
        ca: caText(failure.title),
        tentativa,
      }),
      onLog: opts.onLog,
    });
    if (result.status === "falhou" && /produto/i.test(result.resumo)) {
      return { kind: "possivel-produto", tentativas: tentativa, motivo: result.resumo };
    }
  }
  return {
    kind: "falhou",
    tentativas: opts.limit,
    motivo: `continua falhando após ${opts.limit} tentativa(s): ${failure.error.split("\n")[0]?.slice(0, 200) ?? ""}`,
  };
}
