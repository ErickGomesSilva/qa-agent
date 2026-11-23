import { strict as assert } from "node:assert";
import { describe, it, beforeEach } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "./config.ts";
import {
  beginMission,
  checkGate,
  markRegenerate,
  missionState,
  resetMissionStateForTests,
  startPhase,
  finishMission,
  unitIsDone,
  upsertUnit,
} from "./mission-state.ts";
import { planGeneration, generationInputHash, generationUnitId } from "./generate-agent.ts";
import { parseSubagentResult, runPool } from "./subagents.ts";
import { extractTestBlock } from "./test-block.ts";
import { verifyAndFixCase } from "./fix-loop.ts";
import type { RoteiroFile } from "./roteiro.ts";
import type { PlaywrightOutcome } from "./types.ts";

function useTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "qa-state-"));
  config.workspaceDir = dir;
  mkdirSync(join(dir, "scripts", "falhas"), { recursive: true });
  resetMissionStateForTests();
  return dir;
}

describe("estado da missão", () => {
  beforeEach(() => {
    useTempWorkspace();
    delete process.env.QA_APROVAR;
  });

  it("checkpoint fecha a fase anterior e abre a próxima", () => {
    beginMission("r1", "full", ["requisitos", "mapa"]);
    startPhase("requisitos");
    startPhase("mapa");
    const [req, mapa] = missionState()!.phases;
    assert.equal(req?.status, "concluida");
    assert.equal(mapa?.status, "rodando");
    finishMission("pausada", { motivo: "usuario", fase: "mapa", at: "x" });
    assert.equal(missionState()!.phases[1]?.status, "pausada");
  });

  it("unidades sobrevivem a uma nova rodada e respeitam o hash", () => {
    beginMission("r1", "full");
    upsertUnit("gerador:US_A", { kind: "gerador-us", status: "concluida", inputHash: "h1" });
    resetMissionStateForTests();
    beginMission("r2", "full");
    assert.equal(unitIsDone("gerador:US_A", "h1"), true);
    assert.equal(unitIsDone("gerador:US_A", "h2"), false);
  });

  it("Refazer invalida gerações anteriores", async () => {
    beginMission("r1", "full");
    upsertUnit("gerador:US_A", { kind: "gerador-us", status: "concluida", inputHash: "h1" });
    await new Promise((r) => setTimeout(r, 5));
    markRegenerate();
    assert.equal(unitIsDone("gerador:US_A", "h1"), false);
  });

  it("gate pede aprovação uma vez e libera no Enter seguinte", () => {
    process.env.QA_APROVAR = "roteiro";
    beginMission("r1", "full");
    assert.equal(checkGate("roteiro", "abc"), "parar");
    assert.equal(checkGate("roteiro", "abc"), "seguir");
    assert.equal(checkGate("roteiro", "abc"), "seguir");
    assert.equal(checkGate("roteiro", "mudou"), "parar");
    assert.equal(checkGate("specs", "x"), "seguir");
  });
});

describe("plano de geração por US", () => {
  const roteiro: RoteiroFile = {
    version: 1,
    at: "",
    escopo: { modo: "geral", labels: [], paths: [] } as unknown as RoteiroFile["escopo"],
    coberturaPermissao: { completa: true },
    linhas: [
      { us: "US_A", ca: "CA1", perfil: null, onde: "/a", fazer: "", esperado: "visivel", specHint: "" },
      { us: "US_B", ca: "CA1", perfil: null, onde: "/b", fazer: "", esperado: "visivel", specHint: "" },
    ],
  };

  beforeEach(() => {
    useTempWorkspace();
    beginMission("r", "full");
  });

  it("gera só US sem spec", () => {
    const plan = planGeneration({ roteiro, cases: [], regenerate: false, specExists: (us) => us === "US_A" });
    assert.deepEqual(plan.pending, ["US_B"]);
  });

  it("retoma US cuja geração ficou incompleta mesmo com spec no disco", () => {
    upsertUnit(generationUnitId("US_A"), { kind: "gerador-us", status: "parcial" });
    const plan = planGeneration({ roteiro, cases: [], regenerate: false, specExists: () => true });
    assert.deepEqual(plan.pending, ["US_A"]);
  });

  it("Refazer pula US já refeitas depois do pedido (retomada)", () => {
    markRegenerate();
    const hash = generationInputHash("US_A", [roteiro.linhas[0]!], []);
    upsertUnit(generationUnitId("US_A"), { kind: "gerador-us", status: "concluida", inputHash: hash });
    const plan = planGeneration({ roteiro, cases: [], regenerate: true, specExists: () => true });
    assert.deepEqual(plan.pending, ["US_B"]);
  });
});

describe("sub-agentes", () => {
  it("lê o JSON final cercado", () => {
    const r = parseSubagentResult('feito.\n```json\n{"status":"ok","alterados":["a.ts"],"resumo":"r","pendencias":[]}\n```');
    assert.equal(r.status, "ok");
    assert.deepEqual(r.alterados, ["a.ts"]);
  });
  it("lê JSON sem cerca e marca parcial quando não há JSON", () => {
    assert.equal(parseSubagentResult('ok {"status":"falhou","resumo":"x"}').status, "falhou");
    assert.equal(parseSubagentResult("sem json").status, "parcial");
  });
  it("runPool respeita o limite e não para nos erros", async () => {
    let active = 0;
    let peak = 0;
    const out = await runPool([1, 2, 3, 4, 5], 2, async (n) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (n === 3) throw new Error("x");
      return n * 2;
    });
    assert.equal(peak, 2);
    assert.equal(out.filter((o) => o.ok).length, 4);
  });
});

describe("corretor de trecho", () => {
  const spec = `import { test, expect } from "@playwright/test";

test("US_A CA1 — vê painel @executavel", async ({ page }) => {
  await page.goto("/"); // comentário com ) parêntese
  await expect(page.getByText("a)b")).toBeVisible();
});

test("US_A CA2 — erro @executavel", async ({ page }) => {
  await expect(page.getByRole("alert")).toHaveText(\`x \${1}\`);
});
`;
  it("isola o test() do CA certo", () => {
    const b = extractTestBlock(spec, "tests/US_A.spec.ts › US_A CA2 — erro @executavel");
    assert.ok(b);
    assert.match(b.text, /^test\("US_A CA2/);
    assert.match(b.text, /\}\);$/);
    assert.doesNotMatch(b.text, /CA1/);
    const a = extractTestBlock(spec, "US_A CA1 — vê painel");
    assert.match(a!.text, /toBeVisible\(\);\n\}\);$/);
  });

  function outcome(passed: boolean, error = ""): PlaywrightOutcome {
    return {
      passed,
      exitCode: passed ? 0 : 1,
      stats: { expected: passed ? 1 : 0, unexpected: passed ? 0 : 1, skipped: 0 },
      failures: passed ? [] : [{ title: "US_A CA1", error, grepHint: "US_A.*CA1" }],
      rawJsonPath: "",
      logPath: "",
    };
  }

  it("valida só o caso e não chama sub-agente quando já passa", async () => {
    let runs = 0;
    const r = await verifyAndFixCase({
      failure: { title: "US_A CA1", error: "locator timeout", grepHint: "US_A.*CA1" },
      e2eDir: useTempWorkspace(),
      limit: 3,
      onLog: () => {},
      runCase: async () => {
        runs += 1;
        return outcome(true);
      },
    });
    assert.equal(r.kind, "passou");
    assert.equal(runs, 1);
  });

  it("para por regra (AMBIENTE) sem gastar LLM", async () => {
    const r = await verifyAndFixCase({
      failure: { title: "US_A CA1", error: "x", grepHint: "US_A.*CA1" },
      e2eDir: useTempWorkspace(),
      limit: 3,
      onLog: () => {},
      runCase: async () => outcome(false, "page.goto: net::ERR_CONNECTION_REFUSED"),
    });
    assert.equal(r.kind, "regra");
  });
});

// Evita que o arquivo vazio de requisitos quebre listRequirementCases em outros testes.
writeFileSync(join(mkdtempSync(join(tmpdir(), "qa-x-")), "noop.txt"), "");
