import { guardTurns } from "../src/providers/index.js";
import "./task-env.js";
import { ProjectAccess } from "../src/project-access.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XAgentConfig } from "../src/config.js";
import {
  normalizeTeamPlan,
  OrchestratorEngine,
  renderTeamPlan,
  teamPlanJsonSchema,
} from "../src/orchestrator/engine.js";
import {
  mergeReviewFindings,
  parseReviewReport,
  renderMergedReview,
  type ReviewReport,
} from "../src/orchestrator/review.js";
import { AntigravityAdapter } from "../src/providers/antigravity.js";
import { ClaudeCodeAdapter, createClaudeParserState, parseClaudeJsonLine } from "../src/providers/claude.js";
import { buildCodexExecArgs, CodexAdapter } from "../src/providers/codex.js";
import { parseJsonLoose } from "../src/providers/structured.js";
import type { AgentId, ProviderAdapter, RunTurnOptions, RunTurnResult } from "../src/types.js";

// ---- capture what the adapters would launch, without launching anything
const spawned: Array<{ binary: string; args: string[]; stdinText?: string }> = [];
let scriptedLines: string[] = [];
let exitCode = 0;
const syncCalls: string[][] = [];

vi.mock("../src/providers/subprocess.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/providers/subprocess.js")>();
  return {
    ...actual,
    runJsonlSubprocess: async (o: { binary: string; args: string[]; stdinText?: string; onLine: (l: string) => void }) => {
      spawned.push({ binary: o.binary, args: o.args, stdinText: o.stdinText });
      for (const l of scriptedLines) o.onLine(l);
      return { exitCode, stderr: "", aborted: false };
    },
  };
});
vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return { ...actual, resolveClaudeBinary: () => "claude", resolveAgyBinary: () => "agy", resolveCodexBinary: () => "codex" };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: ((cmd: string, args: string[]) => {
      if (cmd === "agy") {
        syncCalls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      }
      throw new Error("Unexpected subprocess " + cmd);
    }) as unknown as typeof actual.execFile,
  };
});

beforeEach(() => {
  spawned.length = 0;
  syncCalls.length = 0;
  scriptedLines = [];
  exitCode = 0;
});

it.each([
  [new ClaudeCodeAdapter(), { type: "result", result: "partial", is_error: false }],
  [new CodexAdapter(), { type: "item.completed", item: { id: "1", type: "agent_message", text: "partial" } }],
  [new AntigravityAdapter(), { event: "result", result: { status: "SUCCESS", response: "partial" } }],
] as const)("preserves partial output but rejects a nonzero exit on $0.id", async (adapter, line) => {
  scriptedLines = [JSON.stringify(line)];
  exitCode = 7;
  const result = await adapter.runTurn({ prompt: "x", cwd: ".", mode: "readonly", freshSession: true });
  expect(result.text).toContain("partial");
  expect(result.ok).toBe(false);
  expect(result.error).toContain("7");
});

const SCHEMA = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
};

describe("one-off sessions are not persisted", () => {
  it("Claude: --no-session-persistence only for fresh runs, unless configured to keep them", async () => {
    await new ClaudeCodeAdapter().runTurn({ prompt: "x", cwd: ".", mode: "readonly", freshSession: true });
    await new ClaudeCodeAdapter().runTurn({ prompt: "x", cwd: ".", mode: "readonly" });
    await new ClaudeCodeAdapter({ persistOneOffSessions: true }).runTurn({
      prompt: "x",
      cwd: ".",
      mode: "readonly",
      freshSession: true,
    });
    expect(spawned.map((s) => s.args.includes("--no-session-persistence"))).toEqual([true, false, false]);
  });

  it("Codex: --ephemeral on both exec and exec resume", () => {
    expect(buildCodexExecArgs({ mode: "readonly", ephemeral: true })).toContain("--ephemeral");
    const resume = buildCodexExecArgs({ mode: "readonly", threadId: "t1", ephemeral: true });
    expect(resume).toContain("--ephemeral");
    expect(resume.slice(-2)).toEqual(["t1", "-"]);
    expect(buildCodexExecArgs({ mode: "readonly" })).not.toContain("--ephemeral");
  });

  it("agy: deletes exactly the conversation a one-off run created", async () => {
    scriptedLines = [
      JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-1", step_type: "agent_response", state: "DONE", text_delta: "hi" } }),
      JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response: "hi" } }),
    ];
    const agy = new AntigravityAdapter();
    await agy.runTurn({ prompt: "x", cwd: ".", mode: "readonly", freshSession: true });
    expect(syncCalls).toContainEqual(["conversations", "clean", "--yes", "conv-1"]);

    syncCalls.length = 0;
    await agy.runTurn({ prompt: "x", cwd: ".", mode: "readonly" }); // the user's own conversation
    await new AntigravityAdapter({ persistOneOffSessions: true }).runTurn({
      prompt: "x",
      cwd: ".",
      mode: "readonly",
      freshSession: true,
    });
    expect(syncCalls.filter((a) => a[0] === "conversations")).toEqual([]);
  });
});

describe("structured output plumbing", () => {
  it("Claude: passes --json-schema and returns structured_output, hiding the StructuredOutput tool", async () => {
    scriptedLines = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "StructuredOutput", input: { name: "xagent" } }] },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: '{"name":"xagent"}',
        structured_output: { name: "xagent" },
      }),
    ];
    const res = await new ClaudeCodeAdapter().runTurn({
      prompt: "x",
      cwd: ".",
      mode: "readonly",
      outputSchema: SCHEMA,
    });
    const args = spawned[0].args;
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1])).toEqual(SCHEMA);
    expect(res.structured).toEqual({ name: "xagent" });
    expect(res.toolCalls).toEqual([]);
  });

  it("Claude parser keeps structured_output from the result event", () => {
    const state = createClaudeParserState();
    parseClaudeJsonLine(JSON.stringify({ type: "result", result: "{}", structured_output: { a: 1 } }), state);
    expect(state.structured).toEqual({ a: 1 });
  });

  it("Codex: passes the schema as a file next to the other flags", () => {
    const args = buildCodexExecArgs({ mode: "readonly", outputSchemaPath: "C:/tmp/schema.json" });
    expect(args.slice(args.indexOf("--output-schema"), args.indexOf("--output-schema") + 2)).toEqual([
      "--output-schema",
      "C:/tmp/schema.json",
    ]);
    expect(args.at(-1)).toBe("-");
  });

  it("agy: passes --json-schema as a file and falls back to parsing the reply text", async () => {
    scriptedLines = [
      JSON.stringify({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: '{"name":"agy"}' } }),
    ];
    const res = await new AntigravityAdapter({ persistOneOffSessions: true }).runTurn({
      prompt: "x",
      cwd: ".",
      mode: "readonly",
      outputSchema: SCHEMA,
    });
    const args = spawned[0].args;
    expect(args[args.indexOf("--json-schema") + 1]).toMatch(/schema\.json$/);
    expect(res.structured).toEqual({ name: "agy" });
  });

  it("parseJsonLoose handles bare JSON, fenced JSON and prose around it", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonLoose('Sure {"a":3} done')).toEqual({ a: 3 });
    expect(parseJsonLoose("no json")).toBeUndefined();
  });
});

describe("team plan schema", () => {
  it("is strict-mode friendly and round-trips through normalizeTeamPlan", () => {
    const schema = teamPlanJsonSchema(["claude", "codex"]) as {
      required: string[];
      additionalProperties: boolean;
      properties: { subtasks: { items: { required: string[]; properties: Record<string, unknown> } } };
    };
    expect(schema.additionalProperties).toBe(false);
    const item = schema.properties.subtasks.items;
    expect([...item.required].sort()).toEqual(Object.keys(item.properties).sort());

    const plan = normalizeTeamPlan(
      { summary: "s", subtasks: [{ id: "a/b", title: "T", assignee: "codex", prompt: "p", filesHint: [] }] },
      ["claude", "codex"]
    );
    expect(plan).toEqual([{ id: "a-b", title: "T", assignee: "codex", prompt: "p", filesHint: [] }]);
  });
});

// ---- review merging
const finding = (o: Partial<ReviewReport["findings"][number]>): ReviewReport["findings"][number] => ({
  severity: "MEDIUM",
  file: "src/a.ts",
  line: 10,
  title: "t",
  detail: "d",
  suggestion: "s",
  ...o,
});

describe("review merging in code", () => {
  it("does not conflate case-sensitive file paths", () => {
    const result = mergeReviewFindings([
      { agent: "codex", report: { summary: "", findings: [finding({ file: "src/config.ts" })] } },
      { agent: "claude", report: { summary: "", findings: [finding({ file: "src/Config.ts" })] } },
    ]);
    expect(result).toHaveLength(process.platform === "win32" ? 1 : 2);
  });

  it("rejects multiple competing JSON verdicts, even when the first says pass", () => {
    const fence = (body: string) => "```json\n" + body + "\n```";
    expect(parseJsonLoose(fence('{"issues":[]}') + "\n" + fence('{"issues":[{"title":"bad"}]}'))).toBeUndefined();
  });

  it("rejects unparseable successful CLI exits", async () => {
    scriptedLines = ["not-json"];
    const provider = new ClaudeCodeAdapter();
    guardTurns(provider);
    const result = await provider.runTurn({ cwd: ".", mode: "readonly", prompt: "test" });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("有效回答");
  });
  it("merges similar findings across reviewers at the most severe rating, keeping all wording", () => {
    const merged = mergeReviewFindings([
      {
        agent: "claude",
        report: {
          summary: "c",
          findings: [
            finding({ title: "Missing null check on user", line: 10 }),
            finding({ file: "src/b.ts", line: 5, title: "Leaky handle", severity: "LOW" }),
          ],
        },
      },
      {
        agent: "codex",
        report: {
          summary: "x",
          findings: [
            finding({ file: "./src\\a.ts", line: 12, title: "Null check missing for user", severity: "HIGH" }),
            finding({ file: "src/a.ts", line: 11, title: "Unbounded cache growth" }),
          ],
        },
      },
    ]);

    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({
      severity: "HIGH",
      title: "Null check missing for user",
      reporters: ["claude", "codex"],
      alsoDescribedAs: [{ agent: "claude", title: "Missing null check on user" }],
    });
    // Same file and neighbouring line, but a different issue: kept apart.
    expect(merged.map((m) => m.title)).toEqual([
      "Null check missing for user",
      "Unbounded cache growth",
      "Leaky handle",
    ]);

    const text = renderMergedReview(merged, [{ agent: "claude", report: { summary: "c", findings: [] } }]);
    expect(text).toContain("3 个问题");
    expect(text).toContain("其中 1 个由多个模型共同发现");
    expect(text).toContain("发现者：Claude Code、Codex");
  });

  it("pairs exactly the true duplicates of a real two-model review of an 8-line file", () => {
    // Titles from a real Claude Code + Codex review of the same file; every line is within ±3,
    // which used to collapse everything into a single finding.
    const claude = [
      ["SQL 注入：直接把 id 拼接进 SQL", 4],
      ["缓存命中与未命中时返回类型不一致", 6],
      ["`db` 未声明或注入，且很可能是异步接口", 4],
      ["查询不到用户时直接抛 TypeError，且未经校验的结果已被写入缓存", 6],
      ["缓存键判断有缺陷：用真值判断，且普通对象会命中原型属性", 3],
      ["缓存无上限、无过期、无失效机制", 1],
      ["没有任何错误处理", 4],
      ["模块级单例和隐式依赖不利于测试与复用", 1],
      ["id 没有校验，键类型会被隐式转换", 2],
    ] as const;
    const codex = [
      ["直接拼接 SQL 参数导致 SQL 注入风险", 4],
      ["缓存命中与未命中的返回类型不一致", 3],
      ["未处理异步数据库查询及失败缓存", 4],
      ["普通对象作为缓存导致原型链键冲突", 3],
      ["数据库依赖 db 未声明或导入", 4],
      ["未校验查询结果及用户名类型", 6],
      ["缓存缺少容量限制、过期及失效机制", 1],
    ] as const;
    const toReport = (items: ReadonlyArray<readonly [string, number]>): ReviewReport => ({
      summary: "",
      findings: items.map(([title, line]) => finding({ file: "cache.js", title, line })),
    });
    const merged = mergeReviewFindings([
      { agent: "claude", report: toReport(claude) },
      { agent: "codex", report: toReport(codex) },
    ]);

    const pairs = merged
      .filter((m) => m.reporters.length === 2)
      .map((m) => [m.title, m.alsoDescribedAs[0]?.title])
      .sort();
    expect(pairs).toEqual(
      [
        ["SQL 注入：直接把 id 拼接进 SQL", "直接拼接 SQL 参数导致 SQL 注入风险"],
        ["`db` 未声明或注入，且很可能是异步接口", "数据库依赖 db 未声明或导入"],
        ["缓存命中与未命中时返回类型不一致", "缓存命中与未命中的返回类型不一致"],
        ["缓存键判断有缺陷：用真值判断，且普通对象会命中原型属性", "普通对象作为缓存导致原型链键冲突"],
        ["缓存无上限、无过期、无失效机制", "缓存缺少容量限制、过期及失效机制"],
      ].sort()
    );
    expect(merged).toHaveLength(claude.length + codex.length - 5);
  });

  it("never merges a reviewer's own findings with each other", () => {
    const merged = mergeReviewFindings([
      {
        agent: "claude",
        report: { summary: "", findings: [finding({ title: "No tests" }), finding({ title: "No tests" })] },
      },
    ]);
    expect(merged).toHaveLength(2);
  });

  it("without line numbers still needs the same file and similar titles", () => {
    const merged = mergeReviewFindings([
      { agent: "claude", report: { summary: "", findings: [finding({ line: null, title: "No tests" })] } },
      {
        agent: "agy",
        report: {
          summary: "",
          findings: [
            finding({ line: null, title: "no  tests" }),
            finding({ line: null, title: "Slow loop" }),
            finding({ line: null, file: "src/z.ts", title: "No tests" }),
          ],
        },
      },
    ]);
    expect(merged.map((m) => [m.file, m.title, m.reporters.length])).toEqual([
      ["src/a.ts", "No tests", 2],
      ["src/a.ts", "Slow loop", 1],
      ["src/z.ts", "No tests", 1],
    ]);
  });

  it("rejects answers that do not match the schema", () => {
    expect(parseReviewReport({ summary: "x", findings: [{ severity: "BAD" }] })).toBeUndefined();
  });
});

// ---- engine wiring
function provider(id: AgentId, reply: (o: RunTurnOptions) => Partial<RunTurnResult>, calls: RunTurnOptions[] = []): ProviderAdapter {
  return {
    id,
    async checkHealth() {
      return { agent: id, available: true, backend: "mock", readyMessage: "ok" };
    },
    async runTurn(o) {
      calls.push(o);
      return { agent: id, ok: true, text: "", thinking: "", toolCalls: [], durationMs: 1, ...reply(o) };
    },
    async resetSession() {},
    getSessionId: () => undefined,
    getModel: () => undefined,
    setModel() {},
    getEffort: () => undefined,
    setEffort() {},
  };
}

const config = {
  defaultAgent: "claude",
  defaultMode: "write",
  useWorktreeForTeam: false,
  enableSubagents: false,
  maxContextHandoffChars: 4000,
  persistOneOffSessions: false,
  binaries: {},
  models: {},
  efforts: {},
} as XAgentConfig;

const report = (title: string): ReviewReport => ({
  summary: `${title} summary`,
  findings: [finding({ title, line: 10, severity: "HIGH" })],
});

describe("/review with structured output", () => {
  it("merges in code without a synthesis call when every reviewer answered in the schema", async () => {
    const calls: RunTurnOptions[] = [];
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: provider("claude", () => ({ text: "{}", structured: report("Null deref in user loader") }), calls),
        codex: provider("codex", () => ({ text: JSON.stringify(report("User loader null deref")) }), calls), // text-only JSON still counts
        agy: provider("agy", () => ({ text: "```json\n" + JSON.stringify(report("Null deref in the user loader")) + "\n```" }), calls),
      },
    });
    const shown: Array<[string, string | undefined]> = [];
    const results = await engine.runCrossReview("", { onAgentResult: (r, tag) => shown.push([r.text, tag]) });

    expect(calls).toHaveLength(3); // three reviewers, no synthesizer
    expect(calls.every((c) => c.outputSchema !== undefined)).toBe(true);
    expect(results).toHaveLength(4);
    expect(results[3].modelUsed).toContain("未调用模型");
    expect(results[3].notStreamed).toBe(true); // headless output must print it
    expect(results[3].text).toContain("发现者：Claude Code、Codex、Antigravity");
    // Reviewers are shown as readable reports, not JSON.
    expect(shown[0][0]).toContain("**[HIGH] src/a.ts:10** — ");
  });

  it("falls back to a model synthesis when a reviewer did not produce the schema", async () => {
    const calls: RunTurnOptions[] = [];
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: provider("claude", (o) => ({ text: o.prompt.includes("去重合并") ? "MERGED BY MODEL" : "free text review" }), calls),
        codex: provider("codex", () => ({ structured: report("B"), text: "{}" })),
        agy: provider("agy", () => ({ structured: report("C"), text: "{}" })),
      },
    });
    const notes: string[] = [];
    const results = await engine.runCrossReview("", { onSystemNote: (n) => notes.push(n) });
    expect(calls.some((c) => c.prompt.includes("去重合并"))).toBe(true);
    expect(notes).toContain("Claude Code 没有按要求的结构给出审查结果，改由模型合并（会多调用一次模型）。");
    expect(results.at(-1)?.text).toBe("MERGED BY MODEL");
  });
});

describe("raw JSON answers are held back from the live stream", () => {
  it("/review: reviewers' answer text is not streamed, progress is, and a rendered report is shown", async () => {
    const streaming = (id: AgentId, title: string) =>
      provider(id, (o) => {
        o.onEvent?.({ type: "tool_call", agent: id, toolName: "read_file", summary: "cache.js" });
        o.onEvent?.({ type: "text", agent: id, text: JSON.stringify(report(title)) });
        return { text: JSON.stringify(report(title)), structured: report(title) };
      });
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: streaming("claude", "Null deref in user loader"),
        codex: streaming("codex", "User loader null deref"),
        agy: streaming("agy", "Null deref in the user loader"),
      },
    });
    const events: string[] = [];
    const shown: RunTurnResult[] = [];
    await engine.runCrossReview("", {
      onStreamEvent: (e) => events.push(e.type),
      onAgentResult: (r, tag) => tag === "review" && shown.push(r),
    });
    expect(events.filter((t) => t === "text")).toEqual([]);
    expect(events.filter((t) => t === "tool_call")).toHaveLength(3);
    expect(shown).toHaveLength(3);
    for (const r of shown) {
      expect(r.notStreamed).toBe(true);
      expect(r.text).toContain("**[HIGH] src/a.ts:10**");
      expect(r.text).not.toContain('"findings"');
    }
  });

  it("renders a /team plan as a task list", () => {
    expect(
      renderTeamPlan(
        [
          { id: "api", title: "API", assignee: "codex", prompt: "p", filesHint: ["src/api.ts"] },
          { id: "ui", title: "UI", assignee: "agy", prompt: "p" },
        ],
        "Split into backend and frontend."
      )
    ).toBe(
      [
        "Split into backend and frontend.",
        "",
        "拆分为 2 个子任务：",
        "1. [api] API → Codex",
        "   涉及：src/api.ts",
        "2. [ui] UI → Antigravity",
      ].join("\n")
    );
  });
});

describe("/team planner with structured output", () => {
  it("uses the structured plan even when the text is not JSON", async () => {
    const plannerCalls: RunTurnOptions[] = [];
    const codexCalls: RunTurnOptions[] = [];
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: provider(
          "claude",
          (o) =>
            o.outputSchema
              ? {
                  text: "(answer delivered as structured output)",
                  structured: {
                    summary: "s",
                    subtasks: [{ id: "api", title: "API", assignee: "codex", prompt: "BUILD_API", filesHint: [] }],
                  },
                }
              : { text: "verified" },
          plannerCalls
        ),
        codex: provider("codex", () => ({ text: "done" }), codexCalls),
        agy: provider("agy", () => ({ text: "done" })),
      },
    });
    const shown: RunTurnResult[] = [];
    await engine.runTeamWorkflow("build", { onAgentResult: (r, tag) => tag === "team-plan" && shown.push(r) });
    expect(plannerCalls[0].outputSchema).toBeDefined();
    expect(shown[0].text).toBe("s\n\n拆分为 1 个子任务：\n1. [api] API → Codex");
    expect(shown[0].notStreamed).toBe(true);
    expect(codexCalls[0].prompt).toBe("BUILD_API");
  });
});

it.each([false, true])("loads Claude project settings only with persistent trust (%s)", async trusted => {
  const getter = vi.spyOn(ProjectAccess.prototype, "trusted", "get").mockReturnValue(trusted);
  try {
    for (const mode of ["readonly", "write"] as const) {
      await new ClaudeCodeAdapter().runTurn({ prompt: "x", cwd: ".", mode, allowSubagents: false });
      const args = spawned.at(-1)!.args;
      expect(args.includes("--strict-mcp-config")).toBe(!trusted);
      expect(args.includes("--setting-sources")).toBe(!trusted);
      if (!trusted) expect(args[args.indexOf("--setting-sources") + 1]).toBe("user");
    }
  } finally { getter.mockRestore(); }
});

it("never cleans or resumes the AGY main session after a failed one-off", async () => {
  const agy = new AntigravityAdapter();
  const opts = { prompt: "x", cwd: ".", mode: "readonly" } as const;
  scriptedLines = [JSON.stringify({ event: "result", result: { conversation_id: "main", status: "SUCCESS", response: "done" } })];
  await agy.runTurn(opts);
  expect(agy.getSessionId()).toBe("main");
  scriptedLines = ["null"];
  exitCode = 1;
  const failed = await agy.runTurn({ ...opts, freshSession: true });
  expect(failed.sessionId).toBeUndefined();
  expect(agy.getSessionId()).toBe("main");
  expect(syncCalls).toEqual([]);
  expect(spawned).toHaveLength(2);
});

it.each(["council", "review"])("does not pick a failed leader for %s synthesis", async kind => {
  const calls: RunTurnOptions[] = [];
  const engine = new OrchestratorEngine({ cwd: process.cwd(), config, providers: {
    claude: provider("claude", () => ({ ok: false, error: "offline" }), calls),
    codex: provider("codex", () => ({ text: "answer" })),
    agy: provider("agy", () => ({ text: "answer" })),
  }});
  const results = kind === "review" ? await engine.runCrossReview("mock") : await engine.runCouncil("mock");
  expect(calls).toHaveLength(1);
  expect(results.at(-1)?.ok).toBe(true);
  expect(results.at(-1)?.agent).not.toBe("claude");
  if (kind === "review") expect(results.at(-1)?.text).toContain("未完成审查");
});

it("clears missing sessions without automatically rerunning writes", async () => {
  const calls: RunTurnOptions[] = [];
  const p = provider("claude", () => ({ ok: false, error: "Session not found" }), calls);
  p.getSessionId = () => "old";
  p.resetSession = vi.fn(async () => {});
  guardTurns(p);
  await p.runTurn({ mode: "write", prompt: "x", cwd: "." });
  expect(p.resetSession).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(1);
});

it("aborts an idle provider and reports the timeout", async () => {
  const p = provider("claude", () => ({}));
  p.runTurn = ({ signal }) => new Promise(resolve => signal!.addEventListener("abort", () => {
    resolve({ agent: "claude", ok: false, text: "", thinking: "", toolCalls: [], durationMs: 1 });
  }));
  guardTurns(p, 30);
  const result = await p.runTurn({ mode: "readonly", prompt: "x", cwd: "." });
  expect(result.error).toContain("空闲");
});

it("sends new context on Claude resume and clears lost sessions reported in errors", async () => {
  const claude = new ClaudeCodeAdapter();
  guardTurns(claude);
  const turn = { cwd: ".", mode: "readonly", prompt: "next" } as const;
  scriptedLines = ['{"type":"result","session_id":"old","result":"ok"}'];
  await claude.runTurn(turn);
  scriptedLines = ['{"type":"result","is_error":true,"errors":["No conversation found with session ID: old"]}'];
  const failed = await claude.runTurn({ ...turn, systemContext: "handoff", newSessionContext: "full" });
  expect(spawned[1].args).toContain("--resume");
  expect(spawned[1].stdinText).toContain("handoff");
  expect(spawned[1].stdinText).toContain("next");
  expect(failed.error).toContain("No conversation");
  expect(claude.getSessionId()).toBeUndefined();
  expect(spawned).toHaveLength(2);
});

it("records a single successful review for the next native turn", async () => {
  const engine = new OrchestratorEngine({ cwd: process.cwd(), config, providers: {
    claude: provider("claude", () => ({ text: "single finding" })),
    codex: provider("codex", () => ({ ok: false })),
    agy: provider("agy", () => ({ ok: false })),
  }});
  await engine.runCrossReview("mock");
  expect(engine.blackboard.buildDeltaHandoff("claude")).toContain("single finding");
});

it("ignores fences inside JSON strings while rejecting multiple answers", () => {
  const fence = "```";
  const body = { prompt: fence + "ts\nexample\n" + fence };
  const answer = fence + "json\n" + JSON.stringify(body) + "\n" + fence;
  expect(parseJsonLoose(answer)).toEqual(body);
  expect(parseJsonLoose(answer + "\n" + answer)).toBeUndefined();
});

it.each([
  [new ClaudeCodeAdapter(), { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } }],
  [new CodexAdapter(), { type: "item.updated", item: { id: "m", type: "agent_message", text: "partial" } }],
  [new AntigravityAdapter(), { event: "step_update", text_delta: "partial" }],
] as const)("rejects zero-exit streams without a completion event from $0.id", async (adapter, line) => {
  scriptedLines = [JSON.stringify(line)];
  const result = await adapter.runTurn({ prompt: "x", cwd: ".", mode: "readonly", freshSession: true });
  expect(result.ok).toBe(false);
  expect(result.text).toContain("partial");
  expect(result.error).toContain("完成事件");
});

it.each(['{"summary":"cut off",', '```json\n{"summary":"cut off",\n```',
  '{"summary":"x","findings":[{"file":"x","line":1,"title":" ","detail":"","suggestion":"","severity":"HIGH"}]}'
])("rejects incomplete review text %s", async text => {
  const engine = new OrchestratorEngine({cwd:process.cwd(),config:{...config,enabledAgents:["claude"]},providers:{
    claude:provider("claude",()=>({text})),codex:provider("codex",()=>({})),agy:provider("agy",()=>({})),
  }});
  expect((await engine.runCrossReview("test"))[0]).toMatchObject({ok:false,error:expect.stringContaining("不完整")});
});

it.each([["Bash",true],["Read",false]])("distinguishes recovered commands from denied reads: %s", async (toolName,ok) => {
  const prior = [{toolName:String(toolName),detail:"blocked"}];
  const engine = new OrchestratorEngine({cwd:process.cwd(),config:{...config,enabledAgents:["agy"]},providers:{
    claude:provider("claude",()=>({})),codex:provider("codex",()=>({})),
    agy:provider("agy",()=>({text:'{"summary":"recovered","findings":[]}',priorPermissionDenials:prior,permissionDenials:prior})),
  }});
  expect((await engine.runCrossReview("test"))[0].ok).toBe(ok);
});

it("resumes the last successful Codex thread after a failed completed turn",async () => {
  const adapter = new CodexAdapter();
  const send = async (id:string,code:number) => {
    scriptedLines = [JSON.stringify({type:"thread.started",thread_id:id}),
      JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"m",text:"ok"}}),'{"type":"turn.completed"}'];
    exitCode = code;
    return adapter.runTurn({prompt:"test",cwd:".",mode:"readonly"});
  };
  expect((await send("good",0)).ok).toBe(true);
  expect((await send("bad",7)).ok).toBe(false);
  expect(adapter.getSessionId()).toBe("good");
  await send("good",0);
  expect(spawned.at(-1)?.args).toContain("good");
});

it("does not turn AGY banners into an answer",async () => {
  scriptedLines=["Loading…",'{"event":"result","result":{"status":"SUCCESS","response":""}}'];
  const res=await new AntigravityAdapter().runTurn({prompt:"test",cwd:".",mode:"readonly",freshSession:true});
  expect(res.text).toBe("");
});

it.each(["claude","codex","agy"])("does not replace a usable native ID on an empty %s answer", async id => {
  const adapter = id === "claude" ? new ClaudeCodeAdapter() : id === "codex" ? new CodexAdapter() : new AntigravityAdapter();
  guardTurns(adapter);
  adapter.restoreSession("valid-1");
  scriptedLines = id === "claude" ? ['{"type":"result","session_id":"wrong-2","result":""}'] :
    id === "codex" ? ['{"type":"thread.started","thread_id":"wrong-2"}','{"type":"turn.completed"}'] :
    ['{"event":"result","result":{"status":"SUCCESS","conversation_id":"wrong-2","text":""}}'];
  const result = await adapter.runTurn({prompt:"continue",cwd:".",mode:"write"});
  expect(result.ok).toBe(false);
  expect(adapter.getSessionId()).toBe("valid-1");
});

it("does not recover a withdrawn Codex verdict from earlier messages",async()=>{
  scriptedLines=[JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"a",text:'{"summary":"pass","issues":[]}'}}),
    JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"b",text:"撤回，测试失败"}}),'{"type":"turn.completed"}'];
  const res=await new CodexAdapter().runTurn({prompt:"check",mode:"readonly",cwd:".",outputSchema:SCHEMA});
  expect(res.structured).toBeUndefined();
  expect(res.text).toBe("撤回，测试失败");
});
it("treats an empty terminal failure as authoritative",async()=>{
  scriptedLines=['{"type":"turn.failed","error":{"message":""}}','{"type":"turn.completed"}'];
  expect((await new CodexAdapter().runTurn({prompt:"check",mode:"readonly",cwd:"."})).ok).toBe(false);
});
