import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedBlackboard } from "../src/orchestrator/blackboard.js";
import { OrchestratorEngine } from "../src/orchestrator/engine.js";
import { AntigravityAdapter } from "../src/providers/antigravity.js";
import type { AgentId, ProviderAdapter, RunTurnOptions, RunTurnResult } from "../src/types.js";

// Route the adapter's "python" daemon to a Node fake that speaks the bridge protocol.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { fileURLToPath } = await import("node:url");
  const fake = fileURLToPath(new URL("./fixtures/fake-agy-bridge.mjs", import.meta.url));
  return {
    ...actual,
    spawn: ((cmd: string, args: string[], opts: object) =>
      cmd === "fake-python"
        ? actual.spawn(process.execPath, [fake, ...args], opts)
        : actual.spawn(cmd, args, opts)) as typeof actual.spawn,
  };
});

type SdkRunner = (python: string, o: RunTurnOptions) => Promise<RunTurnResult>;
function sdk(adapter: AntigravityAdapter): (o: Partial<RunTurnOptions>) => Promise<RunTurnResult> {
  const run = (adapter as unknown as { runViaPythonSdk: SdkRunner }).runViaPythonSdk.bind(adapter);
  return (o) => run("fake-python", { prompt: "hi", cwd: process.cwd(), mode: "write", ...o });
}

const adapters: AntigravityAdapter[] = [];
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.resetSession();
});

describe("Antigravity SDK daemon sessions", () => {
  it("includes the schema in the Python chat request",async()=>{
    const adapter=new AntigravityAdapter();
    adapters.push(adapter);
    const result=await sdk(adapter)({mode:"readonly",outputSchema:{required:["file","title","detail"]}});
    expect(result.text).toContain('"required":["file","title","detail"]');
  });
  it("passes long Unicode context on stdin and reports the requested SDK tier", async () => {
    const adapter = new AntigravityAdapter();
    adapters.push(adapter);
    const context = "测试\n".repeat(16000);
    const result = await sdk(adapter)({newSessionContext:context, modelOverride:"gemini-4-carbon",effortOverride:"low"});
    expect(result.text).toContain(context);
    expect(result.modelUsed).toBe("gemini-4-carbon-low");
  });
  it("does not resolve cancellation before the daemon exits", async () => {
    const adapter = new AntigravityAdapter();
    adapters.push(adapter);
    const controller = new AbortController();
    const reply = await sdk(adapter)({ prompt: "wait-for-cancel", signal: controller.signal,
      onEvent: ev => { if (ev.type === "init") controller.abort(); } });
    expect(reply.ok).toBe(false);
    expect(reply.sessionId).toMatch(/^fake-\d+$/);
    expect(() => process.kill(Number(reply.sessionId!.slice(5)), 0)).toThrow();
  });
  it("skips non-JSON startup banners and can cancel a stalled startup", async () => {
    const adapter = new AntigravityAdapter();
    adapters.push(adapter);
    const run = sdk(adapter);
    const controller = new AbortController();
    const pending = run({ freshSession: true, systemContext: "stall", signal: controller.signal });
    setTimeout(() => controller.abort(), 80);
    expect(await pending).toMatchObject({ ok: false, error: "已取消执行" });
    const result = await run({ systemContext: "banner" });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("turn=1");
    expect(await run({ signal: controller.signal })).toMatchObject({ ok: false, error: "已取消执行" });
  });
  it("runs fresh turns on a throwaway daemon without touching the ongoing conversation", async () => {
    const adapter = new AntigravityAdapter();
    adapters.push(adapter);
    const run = sdk(adapter);

    const first = await run({ prompt: "one" });
    expect(first.ok).toBe(true);
    const mainSession = adapter.getSessionId();
    expect(first.text).toContain("turn=1");

    // Council-style: readonly + fresh, two in parallel. Must not kill the main daemon or each other.
    const [c1, c2] = await Promise.all([
      run({ prompt: "council-a", mode: "readonly", freshSession: true }),
      run({ prompt: "council-b", mode: "readonly", freshSession: true }),
    ]);
    expect(c1.ok && c2.ok).toBe(true);
    expect(c1.sessionId).not.toBe(mainSession);
    expect(c1.sessionId).not.toBe(c2.sessionId);

    const second = await run({ prompt: "two" });
    expect(adapter.getSessionId()).toBe(mainSession);
    expect(second.text).toContain(`session=${mainSession} turn=2`);
  });

  it("gives a replacement daemon the full history instead of only the delta", async () => {
    const adapter = new AntigravityAdapter();
    adapters.push(adapter);
    const run = sdk(adapter);

    await run({ prompt: "one", systemContext: "DELTA_1", newSessionContext: "FULL_1" });
    const resumed = await run({ prompt: "two", systemContext: "DELTA_2", newSessionContext: "FULL_2" });
    // Reused daemon: delta inlined, full history not re-sent.
    expect(resumed.text).toContain("DELTA_2");
    expect(resumed.text).not.toContain("FULL_2");

    // A mode switch forces a new daemon = new conversation: it must get the full history.
    const replaced = await run({
      prompt: "three",
      mode: "readonly",
      systemContext: "DELTA_3",
      newSessionContext: "FULL_3",
    });
    expect(replaced.text).toContain("turn=1");
    expect(replaced.text).toContain("system=[FULL_3]");
    expect(replaced.text).not.toContain("DELTA_3");
  });
});

describe("full-history handoff", () => {
  it("includes the target's own turns, unlike the delta", () => {
    const bb = new SharedBlackboard();
    bb.recordTurn("agy", "q1", "AGY_OWN_ANSWER");
    bb.recordTurn("claude", "q2", "CLAUDE_ANSWER");
    expect(bb.buildDeltaHandoff("agy")).not.toContain("AGY_OWN_ANSWER");
    expect(bb.buildFullHandoff()).toContain("AGY_OWN_ANSWER");
    expect(bb.buildFullHandoff()).toContain("CLAUDE_ANSWER");
  });

  it("is passed by the engine alongside the delta on every single turn", async () => {
    const seen: RunTurnOptions[] = [];
    const mk = (id: AgentId): ProviderAdapter => ({
      id,
      async checkHealth() {
        return { agent: id, available: true, backend: "m", readyMessage: "ok" };
      },
      async runTurn(o) {
        seen.push(o);
        return { agent: id, ok: true, text: `${id}-answer`, thinking: "", toolCalls: [], durationMs: 1 };
      },
      async resetSession() {},
      getSessionId: () => undefined,
      getModel: () => undefined,
      setModel() {},
      getEffort: () => undefined,
      setEffort() {},
    });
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
        teamFixRounds: 1,
        binaries: {},
        models: {},
        efforts: {},
      },
      providers: { claude: mk("claude"), codex: mk("codex"), agy: mk("agy") },
    });

    await engine.runSingleTurn("agy", "first");
    await engine.runSingleTurn("claude", "second");
    await engine.runSingleTurn("agy", "third");
    const last = seen[2];
    expect(last.systemContext).toContain("claude-answer");
    expect(last.systemContext).not.toContain("agy-answer");
    expect(last.newSessionContext).toContain("agy-answer");
    expect(last.newSessionContext).toContain("claude-answer");
  });
});
