import { beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityAdapter, agyReadonlyNudge } from "../src/providers/antigravity.js";

// Each runJsonlSubprocess call plays the next script; records what agy was launched with.
const launches: string[][] = [];
let scripts: string[][] = [];
const cleaned: string[][] = [];

vi.mock("../src/providers/subprocess.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/providers/subprocess.js")>();
  return {
    ...actual,
    runJsonlSubprocess: async (o: { args: string[]; onLine: (l: string) => void }) => {
      launches.push(o.args);
      for (const l of scripts.shift() ?? []) o.onLine(l);
      return { exitCode: 0, stderr: "", aborted: false };
    },
  };
});
vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return { ...actual, resolveAgyBinary: () => "agy" };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((cmd: string, args: string[], opts: object) => {
      if (cmd === "agy") {
        cleaned.push(args);
        return { status: 0, stdout: "", stderr: "" };
      }
      return actual.spawnSync(cmd, args, opts as never);
    }) as typeof actual.spawnSync,
  };
});

beforeEach(() => {
  launches.length = 0;
  cleaned.length = 0;
  scripts = [];
});

const step = (o: object) => JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-1", ...o } });
const result = (response: string, extra: object = {}) =>
  JSON.stringify({ event: "result", result: { conversation_id: "conv-1", status: "SUCCESS", response, ...extra } });

// Shape of a real agy 1.5 plan-mode run: the denied command ends the turn with an empty reply.
const DENIED_EMPTY = [
  step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "Get-ChildItem -Recurse -Filter cache.js" } } }),
  step({ step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "Get-ChildItem -Recurse -Filter cache.js" }, error: { type: "TOOL_ERROR", message: "permission check failed: user denied permission to run command" } } }),
  result("", { denied_actions: [{ action: "command", display_name: "Bash" }] }),
];
const PLAN_FILE = [
  step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "C:\\Users\\user\\.gemini\\antigravity-cli\\brain\\99e1049f-c6ff-4fc9-bc69-d14aade89c73\\implementation_plan.md" } } }),
  result("I've written a plan to implementation_plan.md. Reply approve to proceed."),
];
const ANSWER = [
  step({ step_index: 4, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "C:\\work\\cache.js" } } }),
  result("## 审查结果\nSQL 注入（第 4 行）"),
];

const promptOf = (args: string[]) => args[args.indexOf("-p") + 1];

describe("agy readonly: recover when plan mode ends the turn without an answer", () => {
  it("continues the same conversation once after a denied command left the reply empty", async () => {
    scripts = [DENIED_EMPTY, ANSWER];
    const res = await new AntigravityAdapter().runTurn({ prompt: "review", cwd: ".", mode: "readonly", freshSession: true });

    expect(launches).toHaveLength(2);
    expect(launches[0]).not.toContain("--conversation");
    expect(launches[1].slice(launches[1].indexOf("--conversation"), launches[1].indexOf("--conversation") + 2)).toEqual([
      "--conversation",
      "conv-1",
    ]);
    expect(launches[1]).toContain("plan"); // still readonly
    expect(promptOf(launches[1])).toContain("不要再执行任何终端命令");

    expect(res.ok).toBe(true);
    expect(res.text).toContain("SQL 注入");
    // Both rounds' calls are kept: the failed command, the denial record, then the read.
    expect(res.toolCalls.map((c) => c.isError === true)).toEqual([true, true, false]);
    expect(res.toolCalls.at(-1)?.toolName).toBe("read_file");
    expect(res.permissionDenials).toHaveLength(1);
    // A one-off conversation is deleted once, after both rounds.
    expect(cleaned).toEqual([["conversations", "clean", "--yes", "conv-1"]]);
  });

  it("asks for the answer in the reply when it stopped to wait for plan approval", async () => {
    scripts = [PLAN_FILE, ANSWER];
    const res = await new AntigravityAdapter().runTurn({ prompt: "how would you fix this?", cwd: ".", mode: "readonly" });
    expect(launches).toHaveLength(2);
    expect(promptOf(launches[1])).toContain("不要等待批准");
    // Real plan paths are long; the summary keeps the file name.
    expect(res.toolCalls[0].summary).toMatch(/^\.\.\..*implementation_plan\.md$/);
    expect(res.text).toContain("SQL 注入");
    expect(cleaned).toEqual([]); // the user's own conversation is kept
  });

  it("recovers a /review answer whose first round stopped after an opening line", async () => {
    const PREAMBLE_DENIED = [
      step({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "I'll start by inspecting the workspace and reading `cache.js`.\n" }),
      ...DENIED_EMPTY.slice(0, 2),
      result("I'll start by inspecting the workspace and reading `cache.js`.\n", {
        denied_actions: [{ action: "command", display_name: "Bash" }],
      }),
    ];
    const report = { summary: "s", findings: [] };
    scripts = [PREAMBLE_DENIED, [result(JSON.stringify(report), { structured_output: report })]];
    const res = await new AntigravityAdapter().runTurn({
      prompt: "review",
      cwd: ".",
      mode: "readonly",
      freshSession: true,
      outputSchema: { type: "object" },
    });
    expect(launches).toHaveLength(2);
    expect(launches[1]).toContain("--json-schema"); // the schema is asked for again
    expect(res.structured).toEqual(report);
  });

  it("nudges at most once", async () => {
    scripts = [DENIED_EMPTY, DENIED_EMPTY];
    const res = await new AntigravityAdapter({ persistOneOffSessions: true }).runTurn({
      prompt: "review",
      cwd: ".",
      mode: "readonly",
      freshSession: true,
    });
    expect(launches).toHaveLength(2);
    expect(res.text).toBe("");
    expect(res.permissionDenials).toHaveLength(2);
  });

  it("leaves normal answers and write mode alone", async () => {
    scripts = [ANSWER];
    await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "readonly" });
    scripts = [DENIED_EMPTY];
    await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "write" });
    expect(launches).toHaveLength(2);
  });

  it("treats any denial, a plan file, or missing structured output as unanswered", () => {
    const base = { ok: true, text: "", toolCalls: [], permissionDenials: [] };
    expect(agyReadonlyNudge(base)).toBeUndefined();
    // Real agy reply: an opening line, then the denied command ended the turn.
    expect(
      agyReadonlyNudge({
        ...base,
        text: "I'll start by inspecting the workspace and reading `cache.js`.",
        permissionDenials: [{ toolName: "Bash", detail: "" }],
      })
    ).toContain("不要再执行任何终端命令");
    expect(agyReadonlyNudge({ ...base, text: "a review in prose" }, true)).toContain("JSON");
    expect(agyReadonlyNudge({ ...base, text: "{}", structured: {} }, true)).toBeUndefined();
    expect(agyReadonlyNudge({ ...base, text: "a review in prose" }, false)).toBeUndefined();
    expect(agyReadonlyNudge({ ...base, permissionDenials: [{ toolName: "Bash", detail: "" }] })).toContain("只读");
    expect(agyReadonlyNudge({ ...base, ok: false, permissionDenials: [{ toolName: "Bash", detail: "" }] })).toBeUndefined();
    const wrote = (summary: string) => ({ ...base, text: "approve?", toolCalls: [{ toolName: "write_file", summary }] });
    expect(agyReadonlyNudge(wrote("C:\\Users\\user\\.gemini\\antigravity-cli\\brain\\c1\\plan.md"))).toContain("不要等待批准");
    expect(agyReadonlyNudge(wrote("/home/user/.gemini/antigravity-cli/brain/c1/implementation_plan.md"))).toContain("不要等待批准");
    expect(agyReadonlyNudge(wrote("C:\\work\\docs\\plan.md"))).toBeUndefined();
  });
});
