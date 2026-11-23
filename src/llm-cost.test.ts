import { strict as assert } from "node:assert";
import { describe, it, beforeEach } from "node:test";
import { estimateCost } from "./llm/pricing.ts";
import { budgetExceeded, recordUsage, resetUsage, usageSnapshot, assertBudget } from "./llm/usage.ts";
import { editFileContent, readFileSlice, selectJson, capToolResult } from "./llm/tools.ts";
import { buildAnthropicBody, toAnthropicTools } from "./llm/anthropic.ts";
import { llmModel, resolveBaseUrl } from "./llm/run.ts";
import { errorSignature, preTriage } from "./pre-triage.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("estimateCost", () => {
  it("cobra leitura de cache bem mais barata que input", () => {
    const full = estimateCost("claude-sonnet-5-5", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    const cached = estimateCost("claude-sonnet-5-5", { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 });
    assert.equal(full, 2);
    assert.equal(cached, 0.1);
  });
  it("devolve undefined para modelo sem preço", () => {
    assert.equal(estimateCost("modelo-desconhecido", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), undefined);
  });
});

describe("livro-caixa de uso", () => {
  beforeEach(() => {
    resetUsage();
    delete process.env.QA_BUDGET_USD;
  });
  it("soma por fase e por unidade", () => {
    recordUsage({ phase: "geracao", role: "geracao", unit: "gerador:US_A", model: "claude-sonnet-5-5", provider: "anthropic", input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 });
    recordUsage({ phase: "triagem", role: "triagem", model: "claude-sonnet-5-5", provider: "anthropic", input: 500, output: 50, cacheRead: 0, cacheWrite: 0 });
    const snap = usageSnapshot();
    assert.equal(snap.total.calls, 2);
    assert.equal(snap.byPhase.geracao?.input, 1000);
    assert.equal(snap.byUnit["gerador:US_A"]?.calls, 1);
  });
  it("estoura o orçamento", () => {
    process.env.QA_BUDGET_USD = "0.001";
    recordUsage({ role: "geral", model: "claude-sonnet-5-5", provider: "anthropic", input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(budgetExceeded(), true);
    assert.throws(() => assertBudget(), /orçamento/);
  });
});

describe("ferramentas de arquivo", () => {
  it("edit_file troca trecho único", () => {
    assert.equal(editFileContent("a b c", "b", "x"), "a x c");
    assert.throws(() => editFileContent("a b b", "b", "x"), /mais de uma vez/);
    assert.throws(() => editFileContent("a", "z", "x"), /não encontrado/);
  });
  it("read_file pagina por linhas", () => {
    const dir = mkdtempSync(join(tmpdir(), "qa-"));
    const f = join(dir, "x.txt");
    writeFileSync(f, Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n"));
    const out = readFileSlice(f, 3, 2);
    assert.match(out, /^3\tl3\n4\tl4/);
    assert.match(out, /offset=5/);
  });
  it("read_json filtra array por campo", () => {
    const data = { linhas: [{ us: "US_A", ca: "CA1" }, { us: "US_B", ca: "CA1" }] };
    const out = selectJson(data, "linhas", "us=US_B");
    assert.match(out, /US_B/);
    assert.doesNotMatch(out, /US_A/);
  });
  it("corta resultado grande com instrução", () => {
    assert.match(capToolResult("x".repeat(100), 10), /truncado/);
  });
});

describe("requisição Anthropic", () => {
  it("não envia temperature e marca cache no system e na última ferramenta", () => {
    const opts = { system: "S", prompt: "P", cwd: ".", onLog: () => {} };
    const tools = toAnthropicTools(opts);
    const body = buildAnthropicBody("claude-sonnet-5-5", opts, tools, [{ role: "user", content: "P" }]);
    assert.equal("temperature" in body, false);
    assert.deepEqual((body.system as Array<{ cache_control?: unknown }>)[0]?.cache_control, { type: "ephemeral" });
    assert.ok(tools[tools.length - 1]?.cache_control);
    assert.equal(tools.filter((t) => t.cache_control).length, 1);
  });
});

describe("configuração do provedor", () => {
  it("ignora LLM_BASE_URL de outro provedor", () => {
    assert.equal(resolveBaseUrl("anthropic", "https://api.openai.com/v1"), "https://api.anthropic.com/v1");
    assert.equal(resolveBaseUrl("anthropic", "https://proxy.interno/v1"), "https://proxy.interno/v1");
    assert.equal(resolveBaseUrl("custom", "https://api.openai.com/v1"), "https://api.openai.com/v1");
  });
  it("modelo por papel", () => {
    process.env.LLM_MODEL_BARATO = "claude-haiku-5-5";
    process.env.LLM_MODEL_GERACAO = "claude-opus-5-5";
    assert.equal(llmModel("triagem"), "claude-haiku-5-5");
    assert.equal(llmModel("geracao"), "claude-opus-5-5");
    delete process.env.LLM_MODEL_BARATO;
    delete process.env.LLM_MODEL_GERACAO;
  });
});

describe("pré-triagem", () => {
  it("rede recusada é AMBIENTE", () => {
    const r = preTriage({ title: "US_A CA1", error: "page.goto: net::ERR_CONNECTION_REFUSED at https://x" });
    assert.equal(r?.classe, "AMBIENTE");
  });
  it("timeout de locator vai para o LLM", () => {
    assert.equal(preTriage({ title: "US_A CA1", error: "locator.click: Timeout 5000ms exceeded" }), undefined);
  });
  it("assinatura ignora números e urls", () => {
    const a = errorSignature({ title: "t", error: "Timeout 5000ms at https://a/1" });
    const b = errorSignature({ title: "t", error: "Timeout 7000ms at https://b/2" });
    assert.equal(a, b);
  });
});
