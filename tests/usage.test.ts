import { describe, expect, it } from "vitest";
import type { XAgentConfig } from "../src/config.js";
import { OrchestratorEngine } from "../src/orchestrator/engine.js";
import { createAgyCliParserState, parseAgyJsonLine } from "../src/providers/antigravity.js";
import { createClaudeParserState, parseClaudeJsonLine } from "../src/providers/claude.js";
import { createCodexParserState, parseCodexJsonLine } from "../src/providers/codex.js";
import { addUsage, agyUsage, claudeUsage, codexUsage, formatUsage } from "../src/providers/usage.js";
import type { AgentId, ProviderAdapter, RunTurnResult, TurnUsage } from "../src/types.js";

// Numbers taken from real runs of each CLI.
const CLAUDE_RESULT = {
  type: "result",
  subtype: "success",
  result: "OK",
  usage: {
    input_tokens: 2,
    cache_creation_input_tokens: 15553,
    cache_read_input_tokens: 28462,
    output_tokens: 4,
    output_tokens_details: { thinking_tokens: 0 },
  },
  total_cost_usd: 0.0651022,
};
const CODEX_TURN = {
  type: "turn.completed",
  usage: { input_tokens: 20090, cached_input_tokens: 14080, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
};
const AGY_RESULT = {
  event: "result",
  result: {
    conversation_id: "c1",
    status: "SUCCESS",
    response: "hi",
    usage: { input_tokens: 15892, output_tokens: 868, thinking_tokens: 564, cache_read_tokens: 11023, total_tokens: 16760 },
  },
};

describe("usage normalisation", () => {
  it("Claude: input counts cache reads and writes; keeps the list-price estimate", () => {
    expect(claudeUsage(CLAUDE_RESULT)).toEqual({
      inputTokens: 44017,
      cachedInputTokens: 28462,
      outputTokens: 4,
      reasoningTokens: 0,
      costUsd: 0.0651022,
    });
  });

  it("Codex: input already includes cached tokens", () => {
    expect(codexUsage(CODEX_TURN.usage)).toEqual({
      inputTokens: 20090,
      cachedInputTokens: 14080,
      outputTokens: 5,
      reasoningTokens: 0,
    });
  });

  it("agy: cache reads and thinking come separately and are added in", () => {
    expect(agyUsage(AGY_RESULT.result.usage)).toEqual({
      inputTokens: 26915,
      cachedInputTokens: 11023,
      outputTokens: 1432,
      reasoningTokens: 564,
    });
  });

  it("treats an all-zero report (e.g. a failed agy run) as no usage", () => {
    expect(agyUsage({ input_tokens: 0, output_tokens: 0 })).toBeUndefined();
    expect(codexUsage(undefined)).toBeUndefined();
  });

  it("adds up, keeping cost only when some part had one", () => {
    const a: TurnUsage = { inputTokens: 10, cachedInputTokens: 5, outputTokens: 2, reasoningTokens: 1 };
    expect(addUsage(a, a)).toEqual({ inputTokens: 20, cachedInputTokens: 10, outputTokens: 4, reasoningTokens: 2, costUsd: undefined });
    expect(addUsage(a, { ...a, costUsd: 0.5 })?.costUsd).toBe(0.5);
    expect(addUsage(undefined, a)).toBe(a);
  });

  it("formats compactly", () => {
    expect(formatUsage(claudeUsage(CLAUDE_RESULT)!)).toBe("输入 44.0k（缓存 28.5k） · 输出 4 · ≈$0.065");
    expect(formatUsage(agyUsage(AGY_RESULT.result.usage)!)).toBe("输入 26.9k（缓存 11.0k） · 输出 1.4k（思考 564）");
    expect(formatUsage({ inputTokens: 2_500_000, cachedInputTokens: 0, outputTokens: 120_000, reasoningTokens: 0, costUsd: 3.456 })).toBe(
      "输入 2.5M · 输出 120k · ≈$3.46"
    );
  });
});

describe("parsers record usage", () => {
  it("Claude result event", () => {
    const state = createClaudeParserState();
    parseClaudeJsonLine(JSON.stringify(CLAUDE_RESULT), state);
    expect(state.usage?.inputTokens).toBe(44017);
  });

  it("Codex sums every turn.completed of a run", () => {
    const state = createCodexParserState();
    parseCodexJsonLine(JSON.stringify(CODEX_TURN), state);
    parseCodexJsonLine(JSON.stringify(CODEX_TURN), state);
    expect(state.usage).toMatchObject({ inputTokens: 40180, outputTokens: 10 });
  });

  it("agy result event", () => {
    const state = createAgyCliParserState();
    parseAgyJsonLine(JSON.stringify(AGY_RESULT), state);
    expect(state.usage?.outputTokens).toBe(1432);
  });
});

// ---- engine totals
function provider(id: AgentId, usage: TurnUsage | undefined): ProviderAdapter {
  return {
    id,
    async checkHealth() {
      return { agent: id, available: true, backend: "mock", readyMessage: "ok" };
    },
    async runTurn(): Promise<RunTurnResult> {
      return { agent: id, ok: true, text: `${id} answer`, thinking: "", toolCalls: [], durationMs: 1, usage };
    },
    async resetSession() {},
    getSessionId: () => undefined,
    getModel: () => undefined,
    setModel() {},
    getEffort: () => undefined,
    setEffort() {},
  };
}

describe("engine keeps per-agent totals, workflow calls included", () => {
  it("counts every run, including the council synthesis", async () => {
    const u: TurnUsage = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: 0 };
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config: {
        defaultAgent: "claude",
        defaultMode: "write",
        useWorktreeForTeam: false,
        enableSubagents: false,
        maxContextHandoffChars: 4000,
        persistOneOffSessions: false,
        autoSwitchModelOnQuota: true,
        binaries: {},
        models: {},
        efforts: {},
      } as XAgentConfig,
      providers: {
        claude: provider("claude", { ...u, costUsd: 0.01 }),
        codex: provider("codex", u),
        agy: provider("agy", undefined), // a CLI that reported nothing
      },
    });
    await engine.runCouncil("q");
    await engine.runSingleTurn("codex", "hi");

    const totals = engine.getUsageTotals();
    // Claude answered and synthesised; Codex answered twice; agy ran once without a report.
    expect(totals.claude).toEqual({ turns: 2, usage: { ...u, inputTokens: 200, outputTokens: 20, costUsd: 0.02 } });
    expect(totals.codex?.turns).toBe(2);
    expect(totals.agy).toEqual({ turns: 1, usage: undefined });
  });
});
