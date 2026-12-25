import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseCli, UsageError } from "../src/cli-args.js";

const engine = vi.hoisted(() => ({
  checkAllHealth: vi.fn(), resetAllSessions: vi.fn(), runCouncil: vi.fn(),
  runCrossReview: vi.fn(), runSingleTurn: vi.fn(), setMode: vi.fn(),
  getLeadAgent: () => "claude",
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
