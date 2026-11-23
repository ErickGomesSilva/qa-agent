import { loadQaSkill } from "./llm/skill.ts";
import { runLlmAgent } from "./llm/run.ts";
import { buildLogicPrompt } from "./prompt-logic.ts";
import { requisitosDestDir, workspaceDir } from "./workspace.ts";
import { hashInput, unitIsDone, upsertUnit } from "./mission-state.ts";
import { listRequirementRns } from "./req-sync.ts";
import { delegarTool, makeDelegationHandler } from "./subagents.ts";
import type { ExploreResult } from "./logic-explore.ts";

export async function runLogicAgent(opts: {
  baseUrl: string;
  explore: ExploreResult;
  onLog: (line: string) => void;
}): Promise<void> {
  const cwd = workspaceDir();
  const inputHash = hashInput({
    rns: listRequirementRns(requisitosDestDir()).map((r) => `${r.us}:${r.rn}:${r.texto}`),
    pages: opts.explore.pages,
    issues: opts.explore.issues.length,
  });
  if (unitIsDone("logica-rn", inputHash)) {
    opts.onLog("agente de lógica: RNs e mapa iguais aos da última rodada concluída — reaproveitado");
    return;
  }
  upsertUnit("logica-rn", { kind: "logica", label: "Regras de negócio", status: "rodando", inputHash });
  opts.onLog("Agente de logica: RNs da documentacao + achados do crawler");
  opts.onLog("▸ fase: Agente IA — regras de negocio e logica-rn.spec.ts");
  await runLlmAgent({
    system: loadQaSkill(),
    prompt: buildLogicPrompt({
      baseUrl: opts.baseUrl,
      pages: opts.explore.pages,
      issueCount: opts.explore.issues.length,
      reportPath: opts.explore.reportPath,
    }),
    cwd,
    onLog: opts.onLog,
    role: "logica",
    unit: "logica-rn",
    extraTools: [delegarTool()],
    toolHandler: makeDelegationHandler({ parent: "logica", onLog: opts.onLog }),
  });
  upsertUnit("logica-rn", { status: "concluida" });
}
