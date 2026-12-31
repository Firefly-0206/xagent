import "./task-env.js";
import { describe, expect, it } from "vitest";
import type { XAgentConfig } from "../src/config.js";
import { describeTurnProblem, OrchestratorEngine } from "../src/orchestrator/engine.js";
import { createClaudeParserState, parseClaudeJsonLine } from "../src/providers/claude.js";
import type { AgentId, ProviderAdapter, RunTurnOptions, RunTurnResult } from "../src/types.js";

type Reply = Partial<RunTurnResult> & { text: string };

function provider(id: AgentId, reply: (o: RunTurnOptions) => Reply, calls: RunTurnOptions[] = []): ProviderAdapter {
  return {
    id,
    async checkHealth() {
      return { agent: id, available: true, backend: "mock", readyMessage: "ok" };
    },
    async runTurn(o) {
      calls.push(o);
      return { agent: id, ok: true, thinking: "", toolCalls: [], durationMs: 1, ...reply(o) };
    },
    async resetSession() {},
    getSessionId: () => undefined,
    getModel: () => undefined,
    setModel() {},
    getEffort: () => undefined,
    setEffort() {},
  };
}

function engineWith(
  providers: Record<AgentId, ProviderAdapter>,
  overrides: Partial<XAgentConfig> = {}
): OrchestratorEngine {
  return new OrchestratorEngine({
    cwd: process.cwd(),
    config: {
      defaultAgent: "claude",
      defaultMode: "write",
      useWorktreeForTeam: false,
      enableSubagents: false,
      maxContextHandoffChars: 4000,
      binaries: {},
      models: {},
      efforts: {},
      ...overrides,
    } as XAgentConfig,
    providers,
  });
}

const DENIED = [{ toolName: "PowerShell", detail: "npm test" }];

describe("Claude permission_denials", () => {
  it("is parsed from the final result (shape from Claude Code 2.1.334)", () => {
    const state = createClaudeParserState();
    parseClaudeJsonLine(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "It didn't work.",
        session_id: "s1",
        permission_denials: [
          {
            tool_name: "PowerShell",
            tool_use_id: "toolu_1",
            tool_input: { command: "git definitely-not-a-command", description: "Run invalid git command" },
          },
        ],
      }),
      state
    );
    expect(state.errorMessage).toBeUndefined();
    expect(state.permissionDenials).toEqual([
      { toolName: "PowerShell", detail: "git definitely-not-a-command" },
    ]);
  });
});

describe("describeTurnProblem", () => {
  const base: RunTurnResult = { agent: "claude", ok: true, text: "done", thinking: "", toolCalls: [], durationMs: 1 };
  it("is silent for a clean turn and reports failures and refusals", () => {
    expect(describeTurnProblem(base)).toBeUndefined();
    expect(describeTurnProblem({ ...base, ok: false, error: "boom\nstack" })).toBe("执行失败：boom");
    expect(describeTurnProblem({ ...base, permissionDenials: DENIED })).toBe(
      "1 个操作被权限拦截：PowerShell(npm test)"
    );
  });
});

describe("engine handling of refused work", () => {
  it("warns after a WRITE turn whose actions were refused, but not in READONLY", async () => {
    const p = (id: AgentId) => provider(id, () => ({ text: "tried", permissionDenials: DENIED }));
    const providers = { claude: p("claude"), codex: p("codex"), agy: p("agy") };

    const notes: string[] = [];
    await engineWith(providers).runSingleTurn("claude", "run tests", { onSystemNote: (n) => notes.push(n) });
    expect(notes.join("\n")).toContain("1 个操作被权限拦截：PowerShell(npm test)");

    const roNotes: string[] = [];
    await engineWith(providers, { defaultMode: "readonly" }).runSingleTurn("claude", "look", {
      onSystemNote: (n) => roNotes.push(n),
    });
    expect(roNotes).toEqual([]);
  });

  const plan = {
    subtasks: [
      { id: "api", title: "API", assignee: "codex", prompt: "build api" },
      { id: "tests", title: "Tests", assignee: "agy", prompt: "write tests" },
    ],
  };
  const planText = "```json\n" + JSON.stringify(plan) + "\n```";

  it("does not certify a review after refused reads", async () => {
    const p = (id: AgentId) => provider(id, () => ({ text: '{"summary":"ok","findings":[]}',
      permissionDenials: [{ toolName: "Read", detail: "file" }] }));
    const result = await engineWith({ claude: p("claude"), agy: p("agy"), codex: p("codex") }).runCrossReview("all");
    expect(result.length).toBeGreaterThan(0);
    expect(result.every(r => !r.ok)).toBe(true);
  });

  it("does not accept blank development replies", async () => {
    const engine = engineWith({
      claude: provider("claude", o => ({ text: o.prompt.startsWith("原始需求") ? '{"summary":"ok","issues":[]}' : planText })),
      agy: provider("agy", () => ({ text: "" })), codex: provider("codex", () => ({ text: "   " })),
    }, { smartScheduling: false });
    expect(await engine.runTeamWorkflow("ship")).toBe(false);
  });

  it("flags a refused subtask to later subtasks, the verifier and the user", async () => {
    const claudeCalls: RunTurnOptions[] = [];
    const agyCalls: RunTurnOptions[] = [];
    const engine = engineWith({
      claude: provider("claude", (o) => ({ text: o.prompt.startsWith("原始需求") ? "VERIFIED" : planText }), claudeCalls),
      codex: provider("codex", () => ({ text: "api attempted", permissionDenials: DENIED })),
      agy: provider("agy", () => ({ text: "tests written" }), agyCalls),
    });

    const notes: string[] = [];
    await engine.runTeamWorkflow("ship it", { onSystemNote: (n) => notes.push(n) });

    // The next subtask is told the API step did not land.
    expect(agyCalls[0].systemContext).toContain("⚠ 未完成：1 个操作被权限拦截");
    // The verifier ran and was told to check it.
    const verify = claudeCalls.find((c) => c.prompt.startsWith("原始需求"));
    expect(verify?.prompt).toContain("- [api] API：1 个操作被权限拦截");
    expect(notes.join("\n")).toContain("1/2 个子任务未能完成");
  });

  it("does not automatically replay a partially denied direct write", async () => {
    let reviews = 0;
    let writes = 0;
    const issue = { subtask: "api", severity: "must_fix", file: "index.ts", title: "API", detail: "missing", fix: "implement" };
    const engine = engineWith({
      claude: provider("claude", o => ({ text: o.prompt.startsWith("原始需求")
        ? JSON.stringify({ summary: "checked", issues: reviews++ ? [] : [issue] }) : planText })),
      codex: provider("codex", () => writes++ ? { text: "fixed" } : { text: "blocked", permissionDenials: DENIED }),
      agy: provider("agy", () => ({ text: "tests" })),
    }, { teamFixRounds: 1, smartScheduling: false });
    expect(await engine.runTeamWorkflow("repair")).toBe(false);
    expect(reviews).toBe(1);
    expect(writes).toBe(1);
  });

  it.each([
    ["Read", false, false], ["Read", true, false], ["Bash", true, true],
    ["Bash", false, false], ["WebSearch", false, true],
  ] as const)("checks verifier denial %s, previous attempt %s", async (toolName, previous, expected) => {
    const refused = [{ toolName, detail: "example" }];
    const engine = engineWith({
      claude: provider("claude", o => o.prompt.startsWith("原始需求")
        ? { text: '{"summary":"reviewed","issues":[]}', permissionDenials: refused, priorPermissionDenials: previous ? refused : [] }
        : { text: planText }),
      codex: provider("codex", () => ({ text: "done" })),
      agy: provider("agy", () => ({ text: "done" })),
    }, { smartScheduling: false });
    expect(await engine.runTeamWorkflow("verify")).toBe(expected);
  });

  it("skips verification when no subtask got done", async () => {
    const claudeCalls: RunTurnOptions[] = [];
    const engine = engineWith({
      claude: provider("claude", () => ({ text: planText }), claudeCalls),
      codex: provider("codex", () => ({ text: "", ok: false, error: "quota exceeded" })),
      agy: provider("agy", () => ({ text: "nope", permissionDenials: DENIED })),
    });

    const notes: string[] = [];
    await engine.runTeamWorkflow("ship it", { onSystemNote: (n) => notes.push(n) });

    expect(claudeCalls).toHaveLength(1); // planner only, no verifier
    const all = notes.join("\n");
    expect(all).toContain("全部 2 个子任务都未能完成，已跳过交叉验收");
    expect(all).toContain("执行失败：quota exceeded");
  });
});
