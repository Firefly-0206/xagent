import { uniqueJson } from "./structured.js";
import { ProjectAccess } from "../project-access.js";
import { inferExtraWritableDirs, resolveClaudeBinary } from "../config.js";
import {
  buildClaudeMcpConfigJson,
  buildSubagentSystemHint,
} from "../mcp/subagent-config.js";
import type {
  EffortLevel,
  PermissionMode,
  ProviderAdapter,
  ProviderHealth,
  RunTurnOptions,
  RunTurnResult,
  PermissionDenial,
  StreamEvent,
  ToolCallRecord,
  TurnUsage,
} from "../types.js";
import { claudeUsage } from "./usage.js";
import { probe, directCommand, runJsonlSubprocess } from "./subprocess.js";
import { firstLine, markToolCallFailed, toolOutputText } from "./tool-summary.js";

export interface ClaudeParserState {
  sessionId?: string;
  model?: string;
  emittedStreamText: boolean;
  emittedStreamThinking: boolean;
  completed?: boolean;
  fullText: string;
  fullThinking: string;
  toolCalls: ToolCallRecord[];
  errorMessage?: string;
  separateText?: boolean;
  /** tool_use id -> position in toolCalls, to attach results to their call. */
  toolUseIndex: Map<string, number>;
  /** From the final result's `permission_denials`. */
  permissionDenials: PermissionDenial[];
  /** From the final result's `structured_output` (when run with --json-schema). */
  structured?: unknown;
  usage?: TurnUsage;
}

export function createClaudeParserState(): ClaudeParserState {
  return {
    emittedStreamText: false,
    emittedStreamThinking: false,
    fullText: "",
    fullThinking: "",
    toolCalls: [],
    toolUseIndex: new Map(),
    permissionDenials: [],
  };
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  if (typeof rec.agent === "string" && typeof rec.task === "string") {
    const mod = typeof rec.model === "string" ? `:${rec.model}` : "";
    const snippet = rec.task.replace(/\s+/g, " ").slice(0, 70);
    return `🤖 子代理 -> ${rec.agent}${mod} | ${snippet}`;
  }
  if (Array.isArray(rec.subtasks)) {
    const targets = rec.subtasks
      .map((s) =>
        s && typeof s === "object"
          ? `${(s as Record<string, unknown>).agent ?? "?"}${
              (s as Record<string, unknown>).model
                ? `:${(s as Record<string, unknown>).model}`
                : ""
            }`
          : "?"
      )
      .join(", ");
    return `🤖 并行子代理 (${rec.subtasks.length}) -> [${targets}]`;
  }
  if (typeof rec.file_path === "string") return rec.file_path;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.command === "string") return rec.command.slice(0, 100);
  if (typeof rec.pattern === "string") return rec.pattern;
  if (typeof rec.url === "string") return rec.url;
  const raw = JSON.stringify(rec);
  return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

export function parseClaudeJsonLine(
  line: string,
  state: ClaudeParserState,
  emit?: (ev: StreamEvent) => void
): void {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
    if (line.includes("structured_") || line.includes("output_json") || line.includes('"json"')) {
      try { uniqueJson(line); } catch { state.errorMessage = "结构化回复含重复字段，已拒绝。"; return; }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  } catch {
    return;
  }

  const type = obj.type;
  if (obj.parent_tool_use_id && (type === "assistant" || type === "stream_event" || type === "result")) return;

  if (type === "system" && obj.subtype === "init") {
    if (typeof obj.session_id === "string") state.sessionId = obj.session_id;
    if (typeof obj.model === "string") state.model = obj.model;
    emit?.({
      type: "init",
      agent: "claude",
      sessionId: state.sessionId,
      model: state.model,
    });
    return;
  }

  if (type === "stream_event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event as Record<string, unknown>;
    if (ev.type === "message_start") {
      state.separateText = !!state.fullText;
      state.emittedStreamText = false;
      state.emittedStreamThinking = false;
    }
    if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
      const delta = ev.delta as Record<string, unknown>;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        state.emittedStreamText = true;
        const text = (state.separateText ? "\n\n" : "") + delta.text;
        state.separateText = false;
        state.fullText += text;
        emit?.({ type: "text", agent: "claude", text });
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        state.emittedStreamThinking = true;
        state.fullThinking += delta.thinking;
        emit?.({ type: "thinking", agent: "claude", text: delta.thinking });
      }
    }
    return;
  }

  if (type === "assistant" && obj.message && typeof obj.message === "object") {
    if (typeof obj.session_id === "string") state.sessionId = obj.session_id;
    const msg = obj.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "thinking" && typeof b.thinking === "string" && !state.emittedStreamThinking) {
        state.fullThinking += b.thinking;
        emit?.({ type: "thinking", agent: "claude", text: b.thinking });
      } else if (b.type === "text" && typeof b.text === "string" && !state.emittedStreamText) {
        const text = (state.fullText ? "\n\n" : "") + b.text;
        state.fullText += text;
        emit?.({ type: "text", agent: "claude", text });
      } else if (b.type === "tool_use" && b.name === "StructuredOutput") {
        // How Claude Code delivers --json-schema answers; not a real action worth showing.
        continue;
      } else if (b.type === "tool_use" && typeof b.name === "string") {
        const summary = summarizeInput(b.input);
        const pos = state.toolCalls.push({ toolName: b.name, summary }) - 1;
        if (typeof b.id === "string") state.toolUseIndex.set(b.id, pos);
        emit?.({
          type: "tool_call",
          agent: "claude",
          toolName: b.name,
          summary,
        });
      }
    }
    state.separateText = !!state.fullText;
    // Reset per-message partial flags for subsequent agentic turns
    state.emittedStreamText = false;
    state.emittedStreamThinking = false;
    return;
  }

  // Tool results come back as user messages carrying tool_result blocks.
  if (type === "user" && obj.message && typeof obj.message === "object") {
    const msg = obj.message as Record<string, unknown>;
    const content = Array.isArray(msg.content) ? msg.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type !== "tool_result") continue;
      const pos = typeof b.tool_use_id === "string" ? state.toolUseIndex.get(b.tool_use_id) : undefined;
      const call = pos !== undefined ? state.toolCalls[pos] : undefined;
      const isError = b.is_error === true;
      const out = firstLine(toolOutputText(b.content));
      if (isError) markToolCallFailed(call, out || "执行失败");
      emit?.({
        type: "tool_result",
        agent: "claude",
        toolName: call?.toolName,
        summary: out || (isError ? "执行失败" : "完成"),
        isError,
      });
    }
    return;
  }

  if (type === "result") {
    state.completed = true;
    if (typeof obj.session_id === "string") state.sessionId = obj.session_id;
    state.usage = claudeUsage(obj);
    if (obj.structured_output !== undefined && obj.structured_output !== null) {
      state.structured = obj.structured_output;
    }
    // e.g. [{ tool_name: "PowerShell", tool_use_id, tool_input: { command, description } }]
    const denials = Array.isArray(obj.permission_denials) ? obj.permission_denials : [];
    for (const d of denials) {
      if (!d || typeof d !== "object") continue;
      const rec = d as Record<string, unknown>;
      state.permissionDenials.push({
        toolName: typeof rec.tool_name === "string" ? rec.tool_name : "tool",
        detail: summarizeInput(rec.tool_input),
      });
    }
    if (obj.is_error === true) {
      const details = Array.isArray(obj.errors) ? obj.errors.map(e =>
        typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "") : [];
      const errText = [typeof obj.result === "string" ? obj.result : "", ...details]
        .filter(Boolean).join("\n") || "Claude Code CLI reported an execution error.";
      state.errorMessage = errText;
      emit?.({ type: "error", agent: "claude", message: errText });
      return;
    }
    if (typeof obj.result === "string" && obj.result.trim() && obj.result !== state.fullText) {
      const delta = state.fullText.trimEnd().endsWith(obj.result.trimEnd()) ? "" :
        obj.result.startsWith(state.fullText) ? obj.result.slice(state.fullText.length) : "\n\n" + obj.result;
      state.fullText = obj.result;
      if (delta) emit?.({ type: "text", agent: "claude", text: delta });
    }
  }
}

const SUBAGENT_MCP_TOOLS = [
  "mcp__xagent_subagents__list_available_subagents",
  "mcp__xagent_subagents__delegate_to_subagent",
  "mcp__xagent_subagents__parallel_subagents",
];

/**
 * Shell tools Claude Code may use for commands. On Windows it runs commands through its
 * `PowerShell` tool, which `Bash` rules do not cover: with only `Bash` allowed, every
 * non-trivial command in WRITE mode was refused as "requires approval" in print mode
 * (reproduced with Claude Code 2.1.334).
 */
export function claudeShellTools(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? ["Bash", "PowerShell"] : ["Bash"];
}

export function buildClaudePermissionArgs(
  mode: PermissionMode,
  withSubagents: boolean,
  platform: NodeJS.Platform = process.platform
): string[] {
  const subagentTools = withSubagents ? SUBAGENT_MCP_TOOLS : [];
  if (mode === "readonly") {
    const args = ["--permission-mode", "plan"];
    if (withSubagents) {
      args.push(`--allowedTools=${["Read", "Glob", "Grep", ...subagentTools].join(",")}`);
    }
    return args;
  }
  const tools = ["Read", "Edit", "Write", "Glob", "Grep", ...claudeShellTools(platform), ...subagentTools];
  return [`--allowedTools=${tools.join(",")}`];
}

export class ClaudeCodeAdapter implements ProviderAdapter {
  public readonly id = "claude" as const;
  private sessionId?: string;
  private readonly configuredBinary?: string;
  private activeModel?: string;
  private activeEffort?: EffortLevel;
  private readonly persistOneOffSessions: boolean;

  constructor(options?: {
    binaryPath?: string;
    model?: string;
    effort?: EffortLevel;
    persistOneOffSessions?: boolean;
  }) {
    this.configuredBinary = options?.binaryPath;
    this.persistOneOffSessions = options?.persistOneOffSessions ?? false;
    this.activeModel = options?.model;
    this.activeEffort = options?.effort;
  }

  public restoreSession(id: string): void { this.sessionId = id; }

  public getSessionId(): string | undefined {
    return this.sessionId;
  }

  public getModel(): string | undefined {
    return this.activeModel;
  }

  public setModel(model: string | undefined): void {
    this.activeModel = model;
  }

  public getEffort(): EffortLevel | undefined {
    return this.activeEffort;
  }

  public setEffort(effort: EffortLevel | undefined): void {
    this.activeEffort = effort;
  }

  public async resetSession(): Promise<void> {
    this.sessionId = undefined;
  }

  public async checkHealth(): Promise<ProviderHealth> {
    const bin = resolveClaudeBinary(this.configuredBinary);
    if (!bin) {
      return {
        agent: "claude",
        available: false,
        backend: "claude CLI",
        readyMessage: "未检测到 claude 官方 CLI",
        setupHint: "npm install -g @anthropic-ai/claude-code && claude login",
      };
    }

    try {
      const env = { ...process.env };
      delete env.CLAUDECODE;
      const res = await probe(...directCommand(bin, ["--version"]), {
        encoding: "utf8",
        timeout: 5000,
        env,
        windowsHide: true,
      });
      const version = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0];
      if (res.status === 0) {
        return {
          agent: "claude",
          available: true,
          backend: "claude CLI",
          binaryPath: bin,
          version: version || "installed",
          readyMessage: `就绪 (${version || "Claude Code"})`,
        };
      }
      return {
        agent: "claude",
        available: false,
        backend: "claude CLI",
        binaryPath: bin,
        readyMessage: `CLI 返回异常状态 (${res.status})`,
        setupHint: "请在终端运行 `claude` 确认订阅登录状态",
      };
    } catch (err) {
      return {
        agent: "claude",
        available: false,
        backend: "claude CLI",
        binaryPath: bin,
        readyMessage: `无法执行 (${err instanceof Error ? err.message : String(err)})`,
        setupHint: "请检查 claude CLI 可执行权限及登录状态",
      };
    }
  }

  public async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
    const startTime = Date.now();
    const bin = resolveClaudeBinary(this.configuredBinary);
    if (!bin) {
      const msg = "未找到官方 Claude Code CLI (`claude`)。请先安装并运行 `claude login`。";
      options.onEvent?.({ type: "error", agent: "claude", message: msg });
      return {
        agent: "claude",
        ok: false,
        text: "",
        thinking: "",
        toolCalls: [],
        durationMs: Date.now() - startTime,
        error: msg,
      };
    }

    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];

    const trusted = options.trustLease ? options.trustLease() : new ProjectAccess(options.cwd).trusted;
    if (!trusted) args.push("--setting-sources", "user", "--strict-mcp-config");

    const model = options.modelOverride ?? this.activeModel;
    if (model) {
      args.push("--model", model);
    }

    const effort = options.effortOverride ?? this.activeEffort;
    if (effort) {
      args.push("--effort", effort);
    }

    const extraDirs = inferExtraWritableDirs(
      options.prompt,
      options.cwd,
      options.addDirs
    );
    for (const dir of extraDirs) {
      args.push("--add-dir", dir);
    }

    if (!options.freshSession && this.sessionId) {
      args.push("--resume", this.sessionId);
    }
    if (options.freshSession && !this.persistOneOffSessions) {
      args.push("--no-session-persistence");
    }
    if (options.outputSchema) {
      args.push("--json-schema", JSON.stringify(options.outputSchema));
    }

    const canMountSubagents =
      trusted && options.allowSubagents === true &&
      Number(process.env.XAGENT_SUBAGENT_DEPTH || "0") === 0;

    if (canMountSubagents) {
      args.push(
        "--mcp-config",
        buildClaudeMcpConfigJson({ cwd: options.cwd, mode: options.mode })
      );
    }

    const systemParts: string[] = [];
    // A fresh or first session has never seen the hint, even if an older session id is cached.
    const isResume = !options.freshSession && Boolean(this.sessionId);
    if (canMountSubagents && !isResume) {
      systemParts.push(buildSubagentSystemHint("claude"));
    }
    const handoff = isResume
      ? options.systemContext
      : options.newSessionContext ?? options.systemContext;
    // A resumed CLI may ignore a new system prompt. Deliver dynamic context with the turn.
    const prompt = handoff
      ? `<context_handoff>\n${handoff}\n</context_handoff>\n\n${options.prompt}`
      : options.prompt;
    if (systemParts.length > 0) {
      args.push("--append-system-prompt", systemParts.join("\n\n"));
    }

    args.push(...buildClaudePermissionArgs(options.mode, canMountSubagents));

    const state = createClaudeParserState();

    try {
      const outcome = await runJsonlSubprocess({
        binary: bin,
        args,
        cwd: options.cwd,
        stdinText: prompt,
        signal: options.signal,
        onLine: (line) => parseClaudeJsonLine(line, state, options.onEvent),
      });

      const durationMs = Date.now() - startTime;
      if (state.fullText.trim() && !outcome.aborted && !options.signal?.aborted && state.completed && state.sessionId && !options.freshSession && !state.errorMessage && outcome.exitCode === 0) {
        this.sessionId = state.sessionId;
      }

      const resolvedModel = state.model ?? model;

      if (outcome.aborted) {
        return {
          agent: "claude",
          modelUsed: resolvedModel,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: state.sessionId,
          durationMs,
          error: "已取消执行",
        };
      }

      if (state.errorMessage || outcome.exitCode !== 0 || !state.completed) {
        const errMsg =
          state.errorMessage ||
          (outcome.exitCode === 0 && !state.completed ? "客户端没有返回有效回答，缺少完成事件。" : outcome.stderr) ||
          `claude 退出码 ${outcome.exitCode ?? "unknown"}`;
        if (!state.errorMessage) {
          options.onEvent?.({ type: "error", agent: "claude", message: errMsg });
        }
        return {
          agent: "claude",
          modelUsed: resolvedModel,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: state.sessionId,
          durationMs,
          error: errMsg,
        };
      }

      options.onEvent?.({
        type: "done",
        agent: "claude",
        fullText: state.fullText,
        sessionId: state.sessionId,
        durationMs,
      });

      return {
        agent: "claude",
        modelUsed: resolvedModel,
        ok: true,
        structured: options.outputSchema ? state.structured : undefined,
        text: state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        sessionId: state.sessionId,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const errMsg = err instanceof Error ? err.message : String(err);
      options.onEvent?.({ type: "error", agent: "claude", message: errMsg });
      return {
        agent: "claude",
        ok: false,
        text: state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        durationMs,
        error: errMsg,
      };
    }
  }
}
