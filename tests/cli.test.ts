import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseCli, UsageError } from "../src/cli-args.js";
import { readPrompt } from "../src/ask-io.js";
import { Readable } from "node:stream";

const engine = vi.hoisted(() => ({
  getEnabledAgents: () => ["claude", "codex", "agy"], withAgents: (_: unknown, fn: () => unknown) => fn(),
  checkAllHealth: vi.fn(), resetAllSessions: vi.fn(), runCouncil: vi.fn(),
  runCrossReview: vi.fn(), runSingleTurn: vi.fn(), setMode: vi.fn(),
  setAgentModel: vi.fn(), setAgentEffort: vi.fn(), getLeadAgent: () => "claude",
}));
vi.mock("../src/orchestrator/engine.js", () => ({ OrchestratorEngine: class {
  constructor() { return engine; }
} }));
vi.mock("../src/providers/index.js", () => ({ createProviders: () => ({}) }));
vi.mock("../src/config.js", () => ({ loadConfig: () => ({}), ConfigError: class extends Error {} }));
vi.mock("../src/ui/App.js", () => ({ App: () => null }));
vi.mock("../src/mcp/subagent-server.js", () => ({ startStdioSubagentServer: vi.fn() }));

const originalExitCode = process.exitCode;
const originalArgv = process.argv;
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = originalExitCode;
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

async function run(...args: string[]) {
  vi.resetModules();
  process.argv = [...originalArgv.slice(0, 2), ...args];
  process.exitCode = 0;
  await import("../src/cli.js");
  return process.exitCode;
}

it.each([
  "ask -a nope hi", "ask --mode readony hi", "ask -m write --mode readonly hi",
  "ask hi --model", "ask --model --mode readonly hi", "ask --effort typo hi",
  "ask --mode= hi", "ask --mod readonly hi", "ask --mode readonly", "ask --agent",
  "tem hello", "doctor extra", "scheduler --debug", "review --mode write", "team",
  "council", "resume one two", "retry --bad", "tasks one two", "update",
])("rejects %s", input => {
  expect(() => parseCli(input.split(" "))).toThrow(UsageError);
});

it("keeps literal prompts and the memory confirmation flag", () => {
  expect(parseCli(["memory", "clear", "--confirm"]).args).toEqual(["clear", "--confirm"]);
  expect(parseCli(["team", "--", "--task"]).args).toEqual(["--task"]);
  expect(parseCli(["ask", "-a", "Codex", "--effort=max", "--model", "custom-id", "--", "--mode", "write"]).ask)
    .toMatchObject({ agent: "codex", effortOverride: "max", modelOverride: "custom-id", mode: undefined, prompt: "--mode write" });
});

it("requires explicit, well-formed permission and undo arguments", () => {
  for (const sub of ["team", "ask", "resume", "retry"]) {
    expect(parseCli([sub, "--allow-once", "task"]).once).toBe(true);
    expect(parseCli([sub, "--", "--allow-once"]).once).toBe(false);
  }
  expect(parseCli(["undo", "--confirm", "123456abcdef"]).args[1]).toBe("123456abcdef");
  expect(parseCli(["undo", "--confirm", "123456abcdef", "--allow-once"]).once).toBe(true);
  expect(() => parseCli(["undo", "--allow-once"])).toThrow(UsageError);
  for (const input of ["trust once", "trust typo", "undo --confirm", "undo now", "ask --mode readonly --allow-once question"]) {
    expect(() => parseCli(input.split(" "))).toThrow(UsageError);
  }
});

it("stops before invoking an agent on invalid mode", async () => {
  expect(await run("ask", "--mode", "readoly", "change")).toBe(2);
  expect(engine.runSingleTurn).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("--mode"));
});

it("reads split UTF-8 safely, preserving newlines and keeping input flags literal", async () => {
  const bytes = Buffer.from("中文\n--allow-once\n");
  expect(await readPrompt("解释", Readable.from([bytes.subarray(0, 1), bytes.subarray(1)])))
    .toBe("解释\n\n中文\n--allow-once\n");
  for (const chunk of ["  ", Buffer.from([255]), Buffer.alloc(1024 * 1024 + 1)]) {
    await expect(readPrompt("", Readable.from([chunk]))).rejects.toThrow(UsageError);
  }
  expect(parseCli(["ask", "--json"], true).ask?.stdin).toBe(true);
  expect(parseCli(["ask", "hello"], true).ask?.stdin).toBe(false);
  expect(parseCli(["ask", "hello", "-"]).ask?.stdin).toBe(true);
  expect(parseCli(["ask", "--", "--json", "-"]).ask).toMatchObject({ json: false, stdin: false, prompt: "--json -" });
  expect(() => parseCli(["ask", "--json", "--json", "hi"])).toThrow(UsageError);
});

it("prints one JSON answer without internal reasoning or session IDs", async () => {
  engine.runSingleTurn.mockImplementation(async (agent, prompt, callbacks) => {
    callbacks.onSystemNote("note");
    return { agent, ok: true, text: prompt, thinking: "secret", sessionId: "secret", durationMs: 7 };
  });
  expect(await run("ask", "--json", "hi")).toBe(0);
  expect(console.log).toHaveBeenCalledOnce();
  const output = vi.mocked(console.log).mock.calls[0][0];
  expect(output).not.toContain("secret");
  expect(JSON.parse(output)).toMatchObject({ ok: true, text: "hi", notes: ["note"] });
});

it("clears configured overrides only for explicit default flags", async () => {
  engine.runSingleTurn.mockResolvedValue({ ok: true, text: "ok" });
  expect(await run("ask", "-a", "agy", "--effort", "default", "--model", "default", "test")).toBe(0);
  expect(engine.setAgentModel).toHaveBeenCalledWith("agy", undefined);
  expect(engine.setAgentEffort).toHaveBeenCalledWith("agy", undefined);
});

it.each([true, false])("returns JSON errors for usage and runtime failures (%s)", async usage => {
  engine.runSingleTurn.mockRejectedValue(new Error("offline"));
  expect(await run("ask", "--json", usage ? "--typo" : "hi")).toBe(usage ? 2 : 1);
  expect(console.log).toHaveBeenCalledOnce();
  expect(JSON.parse(vi.mocked(console.log).mock.calls[0][0])).toMatchObject({ ok: false, error: expect.any(String) });
});

it("distinguishes cleanup, literal team prompts and history listing", () => {
  expect(parseCli(["team", "clean"]).sub).toBe("team-clean");
  expect(parseCli(["team", "--", "clean"]).sub).toBe("team");
  expect(parseCli(["team", "clean", "up", "tests"]).sub).toBe("team");
  expect(() => parseCli(["team", "clean", "--confirm", "bad"])).toThrow();
  expect(parseCli(["undo", "list"]).args).toEqual(["list"]);
  expect(() => parseCli(["undo", "list", "--allow-once"])).toThrow();
});

it("sends an escaped flag as text in readonly mode", async () => {
  engine.runSingleTurn.mockResolvedValue({ ok: true });
  expect(await run("ask", "-m", "readonly", "--", "--help")).toBe(0);
  expect(engine.setMode).toHaveBeenCalledWith("readonly");
  expect(engine.runSingleTurn.mock.calls[0][1]).toBe("--help");
});

it.each([true, false])("doctor readiness %s", async available => {
  engine.checkAllHealth.mockResolvedValue({ claude: { available }, codex: {}, agy: {} });
  expect(await run("doctor")).toBe(available ? 0 : 1);
  expect(engine.resetAllSessions).toHaveBeenCalledOnce();
});

it.each(["review", "council"])("checks every %s result including the summary", async sub => {
  const mock = sub === "review" ? engine.runCrossReview : engine.runCouncil;
  const ok = { ok: true, text: "answer" };
  for (const batch of [[], [ok, { ok: false, text: "partial" }], [{ ok: true, text: " " }], [ok]]) {
    mock.mockResolvedValueOnce(batch);
    expect(await run(sub, "task")).toBe(batch[0] === ok && batch.length === 1 ? 0 : 1);
  }
  expect(engine.resetAllSessions).toHaveBeenCalledTimes(4);
});

it("cleans up sessions and signal handlers on failure", async () => {
  const before = process.listenerCount("SIGINT");
  engine.runSingleTurn.mockRejectedValue(new Error("offline"));
  expect(await run("ask", "task")).toBe(1);
  expect(engine.resetAllSessions).toHaveBeenCalledOnce();
  expect(process.listenerCount("SIGINT")).toBe(before);
});

it.each(["SIGINT", "SIGHUP", "SIGTERM"] as const)("reports cancellation on %s even when the provider returns late", async sig => {
  engine.runSingleTurn.mockImplementation(async (_agent, _text, _printer, signal) => {
    const handler = process.listeners(sig).at(-1)!;
    handler(sig);
    return { ok: signal.aborted };
  });
  expect(await run("ask", "task")).toBe(130);
});

it("scopes collaboration switches without changing literal prompts", () => {
  expect(parseCli(["team", "--agents", "codex,agy", "build"]).selection).toEqual({ agents: "codex,agy" });
  expect(parseCli(["review", "--preset=daily"]).selection).toEqual({ preset: "daily" });
  expect(parseCli(["council", "--", "--agents", "x"]).args).toEqual(["--agents", "x"]);
  expect(() => parseCli(["team", "--agents", "codex,codex", "build"])).toThrow();
  expect(() => parseCli(["review", "--preset=daily", "--agents=agy"])).toThrow();
});

it.each(["ask --json --model --budget eco actual prompt","ask -a --allow-once claude hello",
  "team --agents --preview codex hello","usage yesterday","ask --budget --allow-once eco hi"])("rejects invalid option order or value: %s",args=>{
  expect(()=>parseCli(args.split(" "))).toThrow(UsageError);
});
it("allows clean as a verb with an explicit team",()=>{
  expect(parseCli(["team","--agents","codex","clean","up","docs"]).args).toEqual(["clean","up","docs"]);
});
