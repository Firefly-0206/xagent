import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usageHistory } from "../src/orchestrator/usage-history.js";
import { vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createSubagentMcpServer } from "../src/mcp/subagent-server.js";
import { MODEL_CATALOG, resolveAgyCliModelFlag, resolveModelInput } from "../src/models.js";
import { SharedBlackboard } from "../src/orchestrator/blackboard.js";
import {
  extractTeamPlanJson,
  OrchestratorEngine,
  parsePromptRouting,
} from "../src/orchestrator/engine.js";
import {
  createAgyCliParserState,
  parseAgyJsonLine,
} from "../src/providers/antigravity.js";
import {
  createClaudeParserState,
  parseClaudeJsonLine,
} from "../src/providers/claude.js";
import {
  buildCodexExecArgs,
  createCodexParserState,
  parseCodexJsonLine,
} from "../src/providers/codex.js";
import type {
  AgentId,
  EffortLevel,
  ProviderAdapter,
  RunTurnOptions,
  RunTurnResult,
} from "../src/types.js";

function createMockProvider(
  id: AgentId,
  responder: (opts: RunTurnOptions) => string
): ProviderAdapter {
  let session: string | undefined;
  let activeModel: string | undefined;
  let activeEffort: EffortLevel | undefined;
  return {
    id,
    async checkHealth() {
      return {
        agent: id,
        available: true,
        backend: `mock-${id}`,
        readyMessage: "ready",
      };
    },
    async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
      session = `${id}-session-1`;
      const modelUsed = options.modelOverride ?? activeModel;
      options.onEvent?.({ type: "init", agent: id, sessionId: session, model: modelUsed });
      const text = responder(options);
      options.onEvent?.({ type: "text", agent: id, text });
      options.onEvent?.({
        type: "done",
        agent: id,
        fullText: text,
        sessionId: session,
        durationMs: 12,
      });
      return {
        agent: id,
        modelUsed,
        ok: true,
        text,
        thinking: "",
        toolCalls: [],
        sessionId: session,
        durationMs: 12,
      };
    },
    async resetSession() {
      session = undefined;
    },
    getSessionId() {
      return session;
    },
    getModel() {
      return activeModel;
    },
    setModel(m) {
      activeModel = m;
    },
    getEffort() {
      return activeEffort;
    },
    setEffort(e) {
      activeEffort = e;
    },
  };
}

describe("Antigravity agy CLI stream-json parser", () => {
  it("parses init conversation_id, step_update text_delta/thought_delta, and result", () => {
    const state = createAgyCliParserState();
    parseAgyJsonLine(
      JSON.stringify({
        event: "init",
        conversation_id: "conv-agy-001",
        model: "gemini-4-carbon",
      }),
      state
    );
    parseAgyJsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          thought_delta: "Analyzing architecture...",
          text_delta: "Hello from ",
        },
      }),
      state
    );
    parseAgyJsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          text_delta: "Gemini 4 Carbon!",
        },
      }),
      state
    );
    parseAgyJsonLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Hello from Gemini 4 Carbon!", usage: { total_tokens: 120 } },
      }),
      state
    );

    expect(state.conversationId).toBe("conv-agy-001");
    expect(state.model).toBe("gemini-4-carbon");
    expect(state.fullThinking).toBe("Analyzing architecture...");
    expect(state.fullText).toBe("Hello from Gemini 4 Carbon!");
  });
});

describe("Claude stream-json NDJSON parser", () => {
  it("deduplicates streaming deltas against final assistant message and captures session_id", () => {
    const state = createClaudeParserState();
    parseClaudeJsonLine(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-sess-42",
        model: "claude-sonnet",
      }),
      state
    );
    parseClaudeJsonLine(
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "Hello " },
        },
      }),
      state
    );
    parseClaudeJsonLine(
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "world!" },
        },
      }),
      state
    );
    // Completed assistant message should NOT duplicate already streamed text, but SHOULD capture tool_use
    parseClaudeJsonLine(
      JSON.stringify({
        type: "assistant",
        session_id: "claude-sess-42",
        message: {
          content: [
            { type: "text", text: "Hello world!" },
            { type: "tool_use", name: "Read", input: { file_path: "src/cli.tsx" } },
          ],
        },
      }),
      state
    );
    parseClaudeJsonLine(
      JSON.stringify({
        type: "result",
        is_error: false,
        result: "Hello world!",
        session_id: "claude-sess-42",
      }),
      state
    );

    expect(state.sessionId).toBe("claude-sess-42");
    expect(state.fullText).toBe("Hello world!");
    expect(state.toolCalls).toEqual([{ toolName: "Read", summary: "src/cli.tsx" }]);
  });
});

describe("Codex JSONL parser", () => {
  it("extracts thread_id, incremental agent_message deltas, reasoning, and shell commands", () => {
    const state = createCodexParserState();
    parseCodexJsonLine(
      JSON.stringify({ type: "thread.started", thread_id: "th_999" }),
      state
    );
    parseCodexJsonLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "r1", type: "reasoning", text: "Checking files..." },
      }),
      state
    );
    parseCodexJsonLine(
      JSON.stringify({
        type: "item.started",
        item: { id: "c1", type: "command_execution", command: "git status" },
      }),
      state
    );
    parseCodexJsonLine(
      JSON.stringify({
        type: "item.updated",
        item: { id: "m1", type: "agent_message", text: "Part A" },
      }),
      state
    );
    parseCodexJsonLine(
      JSON.stringify({
        type: "item.completed",
        item: { id: "m1", type: "agent_message", text: "Part A + Part B" },
      }),
      state
    );

    expect(state.threadId).toBe("th_999");
    expect(state.fullThinking).toBe("Checking files...");
    expect(state.fullText).toBe("Part A + Part B");
    expect(state.toolCalls).toEqual([{ toolName: "shell", summary: "git status" }]);
  });

  it("builds modern codex exec args without legacy --full-auto and keeps options before resume session id", () => {
    expect(buildCodexExecArgs({ mode: "write" })).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "-",
    ]);
    expect(buildCodexExecArgs({ mode: "readonly" })).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "-",
    ]);
    expect(
      buildCodexExecArgs({
        mode: "write",
        threadId: "uuid-123",
        model: "test-model-without-native-max",
        effort: "max",
      })
    ).toEqual([
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "-c",
      'sandbox_mode="workspace-write"',
      "--model",
      "test-model-without-native-max",
      "-c",
      'model_reasoning_effort="xhigh"',
      "uuid-123",
      "-",
    ]);
  });

  it("pins the sandbox on resumed codex turns so READONLY is never lost", () => {
    const ro = buildCodexExecArgs({ mode: "readonly", threadId: "t1" });
    expect(ro).toContain('sandbox_mode="read-only"');
    expect(ro.slice(-2)).toEqual(["t1", "-"]);

    const rw = buildCodexExecArgs({
      mode: "write",
      threadId: "t1",
      addDirs: ["C:\\Users\\me\\Desktop"],
    });
    expect(rw).toContain('sandbox_mode="workspace-write"');
    expect(rw).toContain(
      'sandbox_workspace_write.writable_roots=["C:\\\\Users\\\\me\\\\Desktop"]'
    );
  });
});

describe("SharedBlackboard delta handoff", () => {
  it("only sends unseen turns from other agents to save quota", () => {
    const bb = new SharedBlackboard();
    bb.recordTurn("claude", "Design auth", "Use JWT + HttpOnly cookie");

    // Claude already knows its own turn
    expect(bb.buildDeltaHandoff("claude")).toBeUndefined();

    // Codex has not seen Claude's turn yet
    const codexHandoff = bb.buildDeltaHandoff("codex");
    expect(codexHandoff).toContain("Use JWT + HttpOnly cookie");

    bb.recordTurn("codex", "Review auth", "Add CSRF token check");
    // Now Claude should only get Codex's new turn
    const claudeDelta = bb.buildDeltaHandoff("claude");
    expect(claudeDelta).toContain("Add CSRF token check");
    expect(claudeDelta).not.toContain("Use JWT + HttpOnly cookie");
  });
});

describe("Routing & Multi-Agent Orchestrator workflows", () => {
  it("parses @mentions, @agent:model overrides, and @all cleanly", () => {
    expect(parsePromptRouting("@codex fix bug", "claude")).toEqual({
      kind: "single",
      agent: "codex",
      modelOverride: undefined,
      prompt: "fix bug",
    });
    expect(parsePromptRouting("@claude:opus-5.5 refactor parser", "codex")).toEqual({
      kind: "single",
      agent: "claude",
      modelOverride: "claude-opus-5-5",
      prompt: "refactor parser",
    });
    expect(parsePromptRouting("@antigravity:carbon optimize UI", "claude")).toEqual({
      kind: "single",
      agent: "agy",
      modelOverride: "gemini-4-carbon",
      prompt: "optimize UI",
    });
    expect(parsePromptRouting("@all compare SQLite vs Postgres", "claude")).toEqual({
      kind: "council",
      prompt: "compare SQLite vs Postgres",
    });
  });

  it("resolves friendly model names like 6.2Sol, Opus 5.5, Gemini 4 Carbon, and GPT-6.2-Astra", () => {
    expect(resolveModelInput("6.2Sol")).toEqual({
      agent: "codex",
      modelId: "gpt-6.2-sol",
      displayLabel: "GPT-6.2-Sol",
    });
    expect(resolveModelInput("Opus 5.5")).toEqual({
      agent: "claude",
      modelId: "claude-opus-5-5",
      displayLabel: "Claude Opus 5.5",
    });
    expect(resolveModelInput("Gemini 4 Carbon")).toEqual({
      agent: "agy",
      modelId: "gemini-4-carbon",
      displayLabel: "Gemini 4 Carbon",
    });
    expect(resolveModelInput("astra")).toEqual({
      agent: "codex",
      modelId: "gpt-6.2-astra",
      displayLabel: "GPT-6.2-Astra",
    });
    expect(resolveAgyCliModelFlag("gemini-4-carbon", "medium")).toEqual({
      modelArg: "gemini-4-carbon-medium",
    });
    expect(resolveAgyCliModelFlag("gemini-4-carbon", "xhigh")).toEqual({
      modelArg: "gemini-4-carbon-high",
    });
  });

  it("extracts structured JSON team plans", () => {
    const raw = `Here is the plan:\n\`\`\`json\n{"summary":"ok","subtasks":[{"id":"s1","title":"API","assignee":"codex","prompt":"Write API"}]}\n\`\`\``;
    const plan = extractTeamPlanJson(raw, ["claude", "codex", "agy"]);
    expect(plan).toHaveLength(1);
    expect(plan?.[0].assignee).toBe("codex");
  });

  it("runs parallel council across all 3 agents plus synthesis", async () => {
    const engine = new OrchestratorEngine({
      cwd: process.cwd(),
      config: {
        defaultAgent: "claude",
        defaultMode: "write",
        useWorktreeForTeam: false,
        enableSubagents: true,
        maxContextHandoffChars: 4000,
        persistOneOffSessions: false,
        autoSwitchModelOnQuota: true,
        teamFixRounds: 1,
        binaries: {},
        models: {},
        efforts: {},
      },
      providers: {
        claude: createMockProvider("claude", (opts) =>
          opts.prompt.includes("首席架构师") ? "SYNTHESIS_OK" : "CLAUDE_VIEW"
        ),
        codex: createMockProvider("codex", () => "CODEX_VIEW"),
        agy: createMockProvider("agy", () => "AGY_VIEW"),
      },
    });

    const results = await engine.runCouncil("How to structure cache?");
    expect(results).toHaveLength(4); // 3 parallel opinions + 1 lead synthesis
    expect(results[3].text).toBe("SYNTHESIS_OK");
  });
});

describe("Cross-Model Subagent MCP Server (JSON-RPC roundtrip)", () => {
  it("delegates single and parallel tasks across models, resolves aliases, and enforces readonly cap", async () => {
    const capturedOpts: Array<{ agent: AgentId; opts: RunTurnOptions }> = [];
    const providers: Record<AgentId, ProviderAdapter> = {
      claude: createMockProvider("claude", (opts) => {
        capturedOpts.push({ agent: "claude", opts });
        return "CLAUDE_SUB_DONE";
      }),
      codex: createMockProvider("codex", (opts) => {
        capturedOpts.push({ agent: "codex", opts });
        return "CODEX_SUB_DONE";
      }),
      agy: createMockProvider("agy", (opts) => {
        capturedOpts.push({ agent: "agy", opts });
        return "AGY_CARBON_SUB_DONE";
      }),
    };

    const mcpServer = createSubagentMcpServer({
      cwd: process.cwd(),
      parentMode: "readonly", // Parent is readonly -> must cap subagent write requests to readonly!
      depth: 0,
      providers,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-host", version: "1.0.0" });

    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const toolsList = await client.listTools();
    expect(toolsList.tools.map((t) => t.name)).toEqual([
      "list_available_subagents",
      "delegate_to_subagent",
      "parallel_subagents",
    ]);

    const outside = await client.callTool({
      name: "delegate_to_subagent",
      arguments: { agent: "codex", task: "outside", cwd: ".." },
    });
    expect(outside.isError).toBe(true);
    const mixed = await client.callTool({
      name: "parallel_subagents",
      arguments: { subtasks: [
        { agent: "agy", task: "would run" },
        { agent: "codex", task: "outside", addDirs: [".."] },
      ] },
    });
    expect(mixed.isError).toBe(true);
    expect(capturedOpts).toHaveLength(0);

    // 1. Single delegation with shorthand model alias ("carbon" -> "gemini-4-carbon")
    const singleRes = await client.callTool({
      name: "delegate_to_subagent",
      arguments: {
        agent: "agy",
        model: "carbon",
        mode: "write", // Requested write, should be capped to readonly!
        role: "Architecture Critic",
        task: "Audit module boundaries",
      },
    });

    const singleText = (singleRes.content as Array<{ type: string; text: string }>)[0].text;
    expect(singleText).toContain("Antigravity (gemini-4-carbon)");
    expect(singleText).toContain("AGY_CARBON_SUB_DONE");
    expect(capturedOpts[0].opts.mode).toBe("readonly");
    expect(capturedOpts[0].opts.allowSubagents).toBe(false);
    expect(capturedOpts[0].opts.modelOverride).toBe("gemini-4-carbon");

    // 2. Parallel fan-out delegation
    const parallelRes = await client.callTool({
      name: "parallel_subagents",
      arguments: {
        subtasks: [
          { agent: "codex", model: "astra", role: "Security", task: "Check race conditions" },
          { agent: "claude", model: "opus-5.5", role: "Logic", task: "Check state invariants" },
        ],
      },
    });

    const parallelText = (parallelRes.content as Array<{ type: string; text: string }>)[0].text;
    expect(parallelText).toContain("CODEX_SUB_DONE");
    expect(parallelText).toContain("CLAUDE_SUB_DONE");

    await client.close();
    await mcpServer.close();
  });

  it("blocks nested subagent recursion when depth >= 1", async () => {
    const mcpServer = createSubagentMcpServer({
      cwd: process.cwd(),
      parentMode: "write",
      depth: 1,
      providers: {
        claude: createMockProvider("claude", () => "NO"),
        codex: createMockProvider("codex", () => "NO"),
        agy: createMockProvider("agy", () => "NO"),
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "nested-agent", version: "1.0.0" });
    await Promise.all([
      mcpServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const blocked = await client.callTool({
      name: "delegate_to_subagent",
      arguments: { agent: "codex", task: "infinite loop attempt" },
    });

    expect(blocked.isError).toBe(true);
    await client.close();
    await mcpServer.close();
  });
});

it.each(["delegate_to_subagent", "parallel_subagents"])("propagates MCP cancellation and stops queued writes in %s", async name => {
  const provider = createMockProvider("claude", () => "unused");
  const controller = new AbortController();
  let count = 0;
  let cancelled = false;
  provider.runTurn = async ({ signal }) => {
    count++;
    if (!signal) throw new Error("missing signal");
    const stopped = new Promise<void>(resolve => signal.addEventListener("abort", () => {
      cancelled = true;
      resolve();
    }, { once: true }));
    controller.abort();
    await stopped;
    return { agent: "claude", ok: false, text: "", thinking: "", toolCalls: [], durationMs: 1 };
  };
  const server = createSubagentMcpServer({
    cwd: process.cwd(), parentMode: "write", depth: 0,
    providers: { claude: provider, codex: provider, agy: provider },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const task = { agent: "claude", task: "mock", mode: "write" };
    const args = name === "parallel_subagents" ? { subtasks: [task, task] } : task;
    await expect(client.callTool({ name, arguments: args }, undefined,
      { signal: controller.signal, timeout: 2000 })).rejects.toThrow();
    await new Promise(done => setImmediate(done));
    expect(cancelled).toBe(true);
    expect(count).toBe(1);
  } finally { await client.close(); await server.close(); }
});

it("ignores null records in all three JSONL parsers", () => {
  parseClaudeJsonLine("null", createClaudeParserState());
  parseCodexJsonLine("null", createCodexParserState());
  parseAgyJsonLine("null", createAgyCliParserState());
});

it("uses the full final response even after progress was streamed", () => {
  const claude = createClaudeParserState();
  const agy = createAgyCliParserState();
  claude.fullText = agy.fullText = "working...";
  parseClaudeJsonLine(JSON.stringify({ type: "result", result: "answer" }), claude);
  parseAgyJsonLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "answer" } }), agy);
  expect([claude.fullText, agy.fullText]).toEqual(["answer", "answer"]);
});

it("marks both declined shell commands and file edits as refused", () => {
  const state = createCodexParserState();
  for (const type of ["command_execution", "file_change"]) {
    parseCodexJsonLine(JSON.stringify({ type: "item.completed", item: { id: type, type, status: "declined" } }), state);
  }
  expect(state.permissionDenials).toHaveLength(2);
  expect(state.toolCalls.every(tool => tool.isError)).toBe(true);
});

it("serializes independent MCP requests and normalizes dot before memory lookup", async () => {
  const provider = createMockProvider("claude", () => "unused");
  let active = 0, peak = 0;
  const contexts: (string | undefined)[] = [];
  provider.runTurn = async o => {
    contexts.push(o.systemContext);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 35));
    active--;
    return { agent: "claude", ok: true, text: "done", thinking: "", toolCalls: [], durationMs: 1 };
  };
  const server = createSubagentMcpServer({ cwd: process.cwd(), parentMode: "write", depth: 0,
    providers: { claude: provider, codex: provider, agy: provider } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const task = { agent: "claude", task: "test", mode: "write" };
    await Promise.all([
      client.callTool({ name: "delegate_to_subagent", arguments: task }),
      client.callTool({ name: "parallel_subagents", arguments: { subtasks: [{ ...task, cwd: "." }] } }),
    ]);
    expect(peak).toBe(1);
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).toBeTruthy();
    expect(contexts[1]).toBe(contexts[0]);
  } finally { await client.close(); await server.close(); }
});

it("reports permission denials as failed MCP writes", async () => {
  const provider = createMockProvider("claude", () => "unused");
  provider.runTurn = async () => ({
    agent: "claude", ok: true, text: "done", thinking: "", toolCalls: [], durationMs: 1,
    permissionDenials: [{ toolName: "Edit", detail: "blocked" }],
  });
  const server = createSubagentMcpServer({
    cwd: process.cwd(), parentMode: "write", depth: 0,
    providers: { claude: provider, codex: provider, agy: provider },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    const task = { agent: "claude", task: "mock", mode: "write" };
    const root = mkdtempSync(join(tmpdir(),"xa-mcp-usage-"));
    vi.stubEnv("XAGENT_USAGE_DIR",root);
    try {
    for (const name of ["delegate_to_subagent", "parallel_subagents"]) {
      const args = name === "parallel_subagents" ? { subtasks: [task, task] } : task;
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("被拒绝");
      const blank={...task,task:"   "};
      const rejected=await client.callTool({name,arguments:name==="parallel_subagents"?{subtasks:[task,blank]}:blank});
      expect(rejected.isError).toBe(true);
    }
    expect(usageHistory(process.cwd(),"project")).toContain("合计 · 3 次 · 用量未知 · 未上报 3 次 · 失败 3 次");
    } finally { vi.unstubAllEnvs(); rmSync(root,{recursive:true,force:true}); }
  } finally { await client.close(); await server.close(); }
});

it("handles punctuation, bare mentions and filenames", () => {
  expect(parsePromptRouting("@claude, 你好", "agy").prompt).toBe("你好");
  expect(parsePromptRouting("@all", "agy").prompt).toBe("");
  expect(parsePromptRouting("@codex.md 是什么", "agy")).toMatchObject({ agent: "agy", prompt: "@codex.md 是什么" });
});

it("does not mix nested Claude text into parent replies", () => {
  const state = createClaudeParserState();
  const reply = (text: string, parent_tool_use_id?: string) => JSON.stringify({
    type: "assistant", parent_tool_use_id, message: { content: [{ type: "text", text }] },
  });
  parseClaudeJsonLine(reply("nested", "tool"), state);
  parseClaudeJsonLine(reply("main"), state);
  expect(state.fullText).toBe("main");
});

it("distinguishes Codex reconnection events from a failed turn", () => {
  const state = createCodexParserState();
  parseCodexJsonLine('{"type":"error","message":"retry"}', state);
  parseCodexJsonLine('{"type":"turn.completed"}', state);
  expect(state.errorMessage).toBeUndefined();
  parseCodexJsonLine('{"type":"turn.failed","error":{"message":"fatal"}}', state);
  parseCodexJsonLine('{"type":"turn.completed"}', state);
  expect(state.errorMessage).toBe("fatal");
});

it("rejects disabled providers and Claude variants before starting MCP batches", async () => {
  let calls = 0;
  const respond = () => { calls++; return "done"; };
  const server = createSubagentMcpServer({
    cwd: process.cwd(), parentMode: "readonly", depth: 0, enabledAgents: ["codex", "agy"], disableAgyClaude: true,
    providers: { claude: createMockProvider("claude", respond), codex: createMockProvider("codex", respond), agy: createMockProvider("agy", respond) },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-host", version: "1.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    for (const item of [{ agent: "claude" }, { agent: "agy", model: "claude-opus-5-5-high" }]) {
      const result = await client.callTool({ name: "parallel_subagents", arguments: {
        subtasks: [{ agent: "codex", task: "ok" }, { ...item, task: "blocked" }],
      } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("禁用");
    }
    expect(calls).toBe(0);
  } finally { await client.close(); await server.close(); }
});

it("passes max through when a Codex model advertises it", () => {
  MODEL_CATALOG.codex.push({ agent: "codex", id: "test-native-max", aliases: [], label: "Test", description: "", levels: ["high", "max"] });
  try {
    expect(buildCodexExecArgs({ mode: "readonly", model: "test-native-max", effort: "max" }))
      .toContain('model_reasoning_effort="max"');
  } finally { MODEL_CATALOG.codex.pop(); }
});

it("does not stream a second copy of the final paragraph", () => {
  const output:string[]=[];
  const emit=(e:import("../src/types.js").StreamEvent) => { if(e.type==="text") output.push(e.text); };
  const claude=createClaudeParserState();
  const agy=createAgyCliParserState();
  for (const text of ["intro","answer"]) {
    parseClaudeJsonLine(JSON.stringify({type:"assistant",message:{content:[{type:"text",text}]}}),claude,emit);
    parseAgyJsonLine(JSON.stringify({event:"step_update",text_delta:text}),agy,emit);
  }
  parseClaudeJsonLine('{"type":"result","result":"answer"}',claude,emit);
  parseAgyJsonLine('{"event":"result","result":{"response":"answer"}}',agy,emit);
  expect(claude.fullText).toBe("answer");
  expect(agy.fullText).toBe("answer");
  expect(output.join("").match(/answer/g)).toHaveLength(2);
});
