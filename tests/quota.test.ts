import { beforeEach, describe, expect, it, vi } from "vitest";
import type { XAgentConfig } from "../src/config.js";
import { OrchestratorEngine } from "../src/orchestrator/engine.js";
import { AntigravityAdapter } from "../src/providers/antigravity.js";
import {
  agyGroupStatus,
  formatResetTime,
  agyModelGroup,
  isQuotaError,
  parseAgyUsage,
  parseQuotaReset,
} from "../src/providers/quota.js";
import type { AgentId, ProviderAdapter, RunTurnOptions, RunTurnResult } from "../src/types.js";

const AGY_QUOTA =
  "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48h37m59s.";
// Real `agy usage` output (tab separated) while the Gemini weekly quota was used up.
const USAGE_GEMINI_OUT = [
  "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-20T14:00:46Z",
  "Gemini Models\tFive Hour Limit Remaining\tdisabled\t",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t",
].join("\n");
const USAGE_ALL_OUT = USAGE_GEMINI_OUT.replace(/100%/g, "0%");
const USAGE_FINE = USAGE_GEMINI_OUT.replace("\t0%\t", "\t40%\t");

describe("quota messages", () => {
  it("recognises the three CLIs' out-of-quota messages but not plain rate limits", () => {
    expect(isQuotaError(AGY_QUOTA)).toBe(true);
    expect(isQuotaError("You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits")).toBe(true);
    expect(isQuotaError("Your workspace is out of credits. Add credits to continue.")).toBe(true);
    expect(isQuotaError("You've hit your limit · resets 3pm (Asia/Shanghai)")).toBe(true);
    expect(isQuotaError("Claude AI usage limit reached|1767225600")).toBe(true);
    expect(isQuotaError("stream error: quota_exceeded")).toBe(true);

    expect(isQuotaError("rate_limit_error: Number of requests has exceeded your rate limit")).toBe(false);
    expect(isQuotaError("429 Too Many Requests")).toBe(false);
    expect(isQuotaError("已取消执行")).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });

  it("reads reset times in the forms the CLIs use", () => {
    const now = new Date(2026, 11, 18, 10, 0, 0);
    expect(parseQuotaReset(AGY_QUOTA, now)?.getTime()).toBe(now.getTime() + (48 * 3600 + 37 * 60 + 59) * 1000);
    expect(parseQuotaReset("Claude AI usage limit reached|1767225600", now)?.getTime()).toBe(1767225600 * 1000);
    expect(parseQuotaReset("You've hit your limit · resets 3pm", now)).toEqual(new Date(2026, 11, 18, 15, 0, 0));
    // A time already past today means tomorrow.
    expect(parseQuotaReset("resets at 9:30 am", now)).toEqual(new Date(2026, 11, 19, 9, 30, 0));
    expect(parseQuotaReset("You’ve hit your usage limit.", now)).toBeUndefined();
  });

  it("carries rounded minutes into hours", () => {
    expect(formatResetTime(new Date(7199000), new Date(0))).toContain("2 小时 0 分");
  });

  it("parses agy usage and tells which model group is out", () => {
    const windows = parseAgyUsage(USAGE_GEMINI_OUT);
    expect(windows).toHaveLength(4);
    expect(agyGroupStatus(windows, "gemini")).toEqual({
      known: true,
      exhausted: true,
      resetsAt: new Date("2026-12-20T14:00:46Z"),
    });
    expect(agyGroupStatus(windows, "claude-gpt")).toEqual({ known: true, exhausted: false });
    expect(agyGroupStatus(parseAgyUsage("garbage"), "gemini")).toEqual({ known: false, exhausted: false });
  });

  it("maps agy model ids to their quota group; no model means agy's Gemini default", () => {
    expect(agyModelGroup(undefined)).toBe("gemini");
    expect(agyModelGroup("gemini-4-neon-high")).toBe("gemini");
    expect(agyModelGroup("gemini-pro-orchestrator")).toBe("gemini");
    expect(agyModelGroup("claude-sonnet-5-5-low")).toBe("claude-gpt");
    expect(agyModelGroup("some-custom-model")).toBeUndefined();
  });
});

// ---- agy adapter: switching model groups
const launches: string[][] = [];
let scripts: string[][] = [];
let usageOutput = USAGE_GEMINI_OUT;
let usageCalls = 0;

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
    execFile: ((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string) => void) => {
      if (cmd === "agy" && args[0] === "usage") {
        usageCalls++;
        cb(null, usageOutput);
        return undefined;
      }
      throw new Error(`unexpected execFile ${cmd}`);
    }) as unknown as typeof actual.execFile,
    spawnSync: ((cmd: string, args: string[], opts: object) =>
      cmd === "agy" ? { status: 0, stdout: "", stderr: "" } : actual.spawnSync(cmd, args, opts as never)) as typeof actual.spawnSync,
  };
});

beforeEach(() => {
  launches.length = 0;
  scripts = [];
  usageOutput = USAGE_GEMINI_OUT;
  usageCalls = 0;
});

const QUOTA_FAIL = [JSON.stringify({ event: "error", message: AGY_QUOTA })];
const OK = [JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "done" } })];
const modelOf = (args: string[]) => (args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined);

describe("agy: out of Gemini quota, Claude/GPT still available", () => {
  it("never retries a write after a tool has run", async () => {
    scripts = [[JSON.stringify({ event: "step_update", step_update: {
      step_type: "tool", tool_name: "write", state: "DONE", step_index: 1,
    }}), ...QUOTA_FAIL], OK];
    const result = await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "write" });
    expect(result.ok).toBe(false);
    expect(result.toolCalls).toHaveLength(1);
    expect(launches).toHaveLength(1);
  });
  it.each(["write", "readonly"] as const)("preserves earlier denials and avoids replaying writes in %s", async mode => {
    scripts = [[JSON.stringify({ event: "result", result: { status: "ERROR", error: AGY_QUOTA,
      denied_actions: [{ action: "Edit" }] } })], OK];
    const result = await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode });
    expect(launches).toHaveLength(mode === "write" ? 1 : 2);
    expect(result.permissionDenials?.[0].toolName).toBe("Edit");
    expect(result.toolCalls[0].isError).toBe(true);
  });
  it("reports the tightest enabled window and respects the model switch setting", async () => {
    usageOutput = USAGE_GEMINI_OUT;
    expect(await new AntigravityAdapter().getRemainingQuotaPct()).toBe(100);
    expect(await new AntigravityAdapter({ autoSwitchModelOnQuota: false }).getRemainingQuotaPct()).toBe(0);
    const selected = new AntigravityAdapter({model:"claude-sonnet-5-5",autoSwitchModelOnQuota:false});
    expect(await selected.getRemainingQuotaPct("gemini-helium-high")).toBe(0);
    expect(await selected.getRemainingQuotaPct()).toBe(100);
    usageOutput = USAGE_FINE.replace("disabled", "7%");
    expect(await new AntigravityAdapter().getRemainingQuotaPct()).toBe(7);
    usageOutput = "unrecognized";
    expect(await new AntigravityAdapter().getRemainingQuotaPct()).toBeUndefined();
  });
  it("reruns on the other group and keeps using it until the reset", async () => {
    usageOutput = USAGE_GEMINI_OUT.replace("2026-12-20T14:00:46Z", new Date(Date.now() + 3600000).toISOString());
    scripts = [QUOTA_FAIL, OK, OK];
    const agy = new AntigravityAdapter();
    const notes: string[] = [];
    const res = await agy.runTurn({
      prompt: "x",
      cwd: ".",
      mode: "write",
      onEvent: (e) => e.type === "thinking" && notes.push(e.text),
    });
    expect(res.ok).toBe(true);
    expect(launches.map(modelOf)).toEqual([undefined, "claude-sonnet-5-5-high"]);
    expect(notes.join("")).toContain("Gemini 模型额度已用完");

    // The next turn goes straight to the other group: no failing attempt first.
    await agy.runTurn({ prompt: "y", cwd: ".", mode: "write", effortOverride: "low" });
    expect(launches.map(modelOf)).toEqual([undefined, "claude-sonnet-5-5-high", "claude-sonnet-5-5-low"]);
    expect(await agy.getQuotaSummary()).toContain("已自动改用 claude-sonnet-5-5");
  });

  it("does not switch when both groups are out, or when agy says the group is fine", async () => {
    usageOutput = USAGE_ALL_OUT;
    scripts = [QUOTA_FAIL];
    const res = await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "write" });
    expect(res.ok).toBe(false);
    expect(launches).toHaveLength(1);

    usageOutput = USAGE_FINE;
    scripts = [QUOTA_FAIL];
    await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "write" });
    expect(launches).toHaveLength(2);
  });

  it("can be turned off, and leaves other failures alone", async () => {
    scripts = [QUOTA_FAIL];
    await new AntigravityAdapter({ autoSwitchModelOnQuota: false }).runTurn({ prompt: "x", cwd: ".", mode: "write" });
    scripts = [[JSON.stringify({ event: "error", message: "network down" })]];
    await new AntigravityAdapter().runTurn({ prompt: "x", cwd: ".", mode: "write" });
    expect(launches).toHaveLength(2);
    expect(usageCalls).toBe(0);
  });

  it("reports the quota table for /status", async () => {
    const text = await new AntigravityAdapter().getQuotaSummary();
    expect(text).toContain("Gemini 剩余 Weekly Limit 0%：已用完");
    expect(text).toContain("Claude/GPT 剩余 Weekly Limit 100%，Five Hour Limit 100%");
  });
});

// ---- engine: skipping agents that are out of quota
// Keeps its model on `this`, like the real adapters, so wrapping must not split state.
function provider(id: AgentId, reply: () => Partial<RunTurnResult>, calls: string[]): ProviderAdapter & { model?: string } {
  return {
    id,
    model: undefined as string | undefined,
    async checkHealth() {
      return { agent: id, available: true, backend: "mock", readyMessage: "ok" };
    },
    async runTurn(this: { model?: string }, o: RunTurnOptions) {
      calls.push(`${id}:${this.model ?? "default"}`);
      return { agent: id, ok: true, text: `${id} says ${o.prompt.slice(0, 5)}`, thinking: "", toolCalls: [], durationMs: 1, ...reply() };
    },
    async resetSession() {},
    getSessionId: () => undefined,
    getModel(this: { model?: string }) {
      return this.model;
    },
    setModel(this: { model?: string }, m: string | undefined) {
      this.model = m;
    },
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
  autoSwitchModelOnQuota: true,
  binaries: {},
  models: {},
  efforts: {},
} as XAgentConfig;

describe("engine: agents out of quota are skipped by multi-agent commands", () => {
  it("skips a capped agent until it succeeds again, and says so", async () => {
    const calls: string[] = [];
    let codexReply: Partial<RunTurnResult> = { ok: false, text: "", error: "You’ve hit your usage limit. Upgrade to Pro." };
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: provider("claude", () => ({}), calls),
        codex: provider("codex", () => codexReply, calls),
        agy: provider("agy", () => ({}), calls),
      },
    });

    await engine.runCouncil("first");
    expect(engine.getQuotaBlocks().map((b) => b.agent)).toEqual(["codex"]);
    // No reset time in Codex's message: look again after the default wait.
    const wait = engine.getQuotaBlocks()[0].until.getTime() - Date.now();
    expect(wait).toBeGreaterThan(OrchestratorEngine.QUOTA_RETRY_MS - 5000);

    calls.length = 0;
    const notes: string[] = [];
    await engine.runCouncil("second", { onSystemNote: (n) => notes.push(n) });
    expect(calls.some((c) => c.startsWith("codex"))).toBe(false);
    expect(notes[0]).toContain("以下 Agent 额度已用完，本次跳过：Codex");

    // Talking to it directly still works, and a success lifts the block.
    codexReply = {};
    await engine.runSingleTurn("codex", "hello");
    expect(engine.getQuotaBlocks()).toEqual([]);
  });

  it("does not break model switching through the engine", async () => {
    const calls: string[] = [];
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config,
      providers: {
        claude: provider("claude", () => ({}), calls),
        codex: provider("codex", () => ({}), calls),
        agy: provider("agy", () => ({}), calls),
      },
    });
    engine.setAgentModel("codex", "gpt-6");
    expect(engine.getAllModels().codex).toBe("gpt-6");
    await engine.runSingleTurn("codex", "hi");
    expect(calls).toEqual(["codex:gpt-6"]);
  });
});

it("recognizes explicit offsets and named reset zones", () => {
  const now = new Date("2026-12-18T08:00:00Z");
  expect(parseQuotaReset("resets 3pm (Asia/Shanghai)", now)?.toISOString()).toBe("2026-12-19T07:00:00.000Z");
  expect(parseQuotaReset("resets at 2026-12-19T15:00:00+08:00", now)?.toISOString()).toBe("2026-12-19T07:00:00.000Z");
  expect(parseQuotaReset("resets 3pm (Unknown/Zone)", now)).toBeUndefined();
  expect(isQuotaError("usage_limit_reached")).toBe(true);
});

it("recognizes long units and try-again clock prompts", () => {
  const now = new Date(2026, 0, 1, 1);
  expect(parseQuotaReset("3 days 4 hours", now)?.getTime()).toBe(now.getTime() + 76 * 3600000);
  expect(parseQuotaReset("3:14 PM", now)).toEqual(new Date(2026, 0, 1, 15, 14));
  expect(parseQuotaReset("Resets in 3 days 4 hours", now)?.getTime()).toBe(now.getTime() + 76 * 3600000);
  expect(parseQuotaReset("Try again at 3:14 PM", now)).toEqual(new Date(2026, 0, 1, 15, 14));
});
