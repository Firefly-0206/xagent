import { MODEL_CATALOG } from "../models.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferExtraWritableDirs, resolveCodexBinary } from "../config.js";
import {
  buildCodexMcpArgs,
  buildSubagentSystemHint,
} from "../mcp/subagent-config.js";
import type {
  EffortLevel,
  ProviderAdapter,
  ProviderHealth,
  RunTurnOptions,
  RunTurnResult,
  StreamEvent,
  ToolCallRecord,
  PermissionDenial,
  TurnUsage,
} from "../types.js";
import { addUsage, codexUsage } from "./usage.js";
import { probe, directCommand, runJsonlSubprocess } from "./subprocess.js";
import { parseJsonLoose } from "./structured.js";
import { firstLine, markToolCallFailed } from "./tool-summary.js";

export interface CodexParserState {
  threadId?: string;
  itemProgress: Map<string, number>;
  completed?: boolean;
  fullText: string;
  fullThinking: string;
  toolCalls: ToolCallRecord[];
  permissionDenials: PermissionDenial[];
  errorMessage?: string;
  turnFailed?: boolean;
  /** item id -> position in toolCalls, to attach results to their call. */
  toolItemIndex: Map<string, number>;
  /** Full text of the latest agent_message: the final answer (JSON under --output-schema). */
  messages?: Map<string, string>;
  lastMessageText: string;
  usage?: TurnUsage;
}

/**
 * On Windows codex reports commands wrapped as `"...\powershell.exe" -Command '<cmd>'`;
 * show just `<cmd>`.
 */
export function unwrapCodexShellCommand(command: string): string {
  const m = /^"?[^"]*?(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?"?\s+(?:-Command|-c|\/c|\/C)\s+'([\s\S]*)'\s*$/i.exec(
    command.trim()
  );
  return m ? m[1].replace(/''/g, "'") : command;
}

export function createCodexParserState(): CodexParserState {
  return {
    toolItemIndex: new Map<string, number>(),
    lastMessageText: "",
    itemProgress: new Map<string, number>(),
    fullText: "",
    fullThinking: "",
    toolCalls: [],
    permissionDenials: [],
  };
}

export function parseCodexJsonLine(
  line: string,
  state: CodexParserState,
  emit?: (ev: StreamEvent) => void
): void {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  } catch {
    return;
  }

  const type = obj.type;

  if (type === "thread.started" && typeof obj.thread_id === "string") {
    state.threadId = obj.thread_id;
    emit?.({
      type: "init",
      agent: "codex",
      sessionId: state.threadId,
      model: "codex",
    });
    return;
  }

  if (
    (type === "item.started" || type === "item.updated" || type === "item.completed") &&
    obj.item &&
    typeof obj.item === "object"
  ) {
    const item = obj.item as Record<string, unknown>;
    const itemId = typeof item.id === "string" ? item.id : `anon-${state.itemProgress.size}-${state.messages?.size ?? 0}`;
    const itemType = item.type;

    if (itemType === "reasoning" && typeof item.text === "string") {
      const prevLen = state.itemProgress.get(itemId) ?? 0;
      const delta = item.text.slice(prevLen);
      if (delta.length > 0) {
        state.itemProgress.set(itemId, item.text.length);
        state.fullThinking += delta;
        emit?.({ type: "thinking", agent: "codex", text: delta });
      }
      return;
    }

    if (itemType === "agent_message" && typeof item.text === "string") {
      state.lastMessageText = item.text;
      const messages = state.messages ??= new Map<string, string>();
      messages.set(itemId, item.text);
      const previous = state.fullText;
      state.fullText = [...messages.values()].filter(Boolean).reduce((a, b) =>
        a + (a && !a.endsWith("\n") ? "\n\n" : "") + b, "");
      const delta = state.fullText.startsWith(previous) ? state.fullText.slice(previous.length) : "\n\n" + item.text;
      if (delta) emit?.({ type: "text", agent: "codex", text: delta });
      return;
    }

    if (itemType === "command_execution" && (type === "item.started" || type === "item.completed")) {
      if (type === "item.completed" && item.status === "declined") {
        state.permissionDenials.push({ toolName: "shell", detail: String(item.command ?? "command") });
      }
      let pos = state.toolItemIndex.get(itemId);
      if (pos === undefined) {
        const cmd = unwrapCodexShellCommand(typeof item.command === "string" ? item.command : "");
        const summary = cmd.length > 100 ? `${cmd.slice(0, 97)}...` : cmd;
        pos = state.toolCalls.push({ toolName: "shell", summary }) - 1;
        state.toolItemIndex.set(itemId, pos);
        emit?.({ type: "tool_call", agent: "codex", toolName: "shell", summary });
      }
      if (type === "item.completed") {
        const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
        const isError =
          (exitCode !== undefined && exitCode !== 0) ||
          item.status === "failed" ||
          item.status === "declined";
        const out = firstLine(typeof item.aggregated_output === "string" ? item.aggregated_output : "");
        const summary =
          out || (exitCode !== undefined ? `退出码 ${exitCode}` : isError ? "执行失败" : "完成");
        if (isError) {
          markToolCallFailed(
            state.toolCalls[pos],
            exitCode !== undefined && exitCode !== 0 ? `退出码 ${exitCode}${out ? `, ${out}` : ""}` : summary
          );
        }
        emit?.({ type: "tool_result", agent: "codex", toolName: "shell", summary, isError });
      }
      return;
    }

    if (itemType === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes
        .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>).path : undefined))
        .filter((p): p is string => typeof p === "string");
      const summary = paths.join(", ") || "modified files";
      const failed = item.status === "failed" || item.status === "declined";
      if (item.status === "declined") state.permissionDenials.push({ toolName: "file_change", detail: summary });
      const prior=state.toolItemIndex.get(itemId);
      const record={toolName:"file_change",summary,isError:failed || undefined};
      if (prior===undefined) {
        state.toolItemIndex.set(itemId,state.toolCalls.push(record)-1);
        emit?.({ type: "tool_call", agent: "codex", toolName: "file_change", summary });
      } else state.toolCalls[prior]=record;
      if (type!=="item.completed") return;
      emit?.({
        type: "tool_result",
        agent: "codex",
        toolName: "file_change",
        summary: failed ? "文件修改失败" : `已修改 ${paths.length || 1} 个文件`,
        isError: failed,
      });
      return;
    }

    if (itemType === "mcp_tool_call" && !state.toolItemIndex.has(itemId)) {
      const toolName = typeof item.tool === "string" ? item.tool : "mcp_tool";
      const server = typeof item.server === "string" ? `${item.server}:` : "";
      let summary = "";
      if (item.arguments && typeof item.arguments === "object") {
        const a = item.arguments as Record<string, unknown>;
        if (typeof a.agent === "string" && typeof a.task === "string") {
          summary = `🤖 -> ${a.agent}${a.model ? `:${a.model}` : ""} | ${a.task
            .replace(/\s+/g, " ")
            .slice(0, 70)}`;
        } else if (Array.isArray(a.subtasks)) {
          summary = `🤖 并行 ${a.subtasks.length} 个子代理`;
        }
      }
      const pos = state.toolCalls.push({ toolName: `${server}${toolName}`, summary }) - 1;
      state.toolItemIndex.set(itemId, pos);
      emit?.({
        type: "tool_call",
        agent: "codex",
        toolName: `${server}${toolName}`,
        summary,
      });
      if (type!=="item.completed") return;
    }
  }

  if (
    type === "item.completed" &&
    obj.item &&
    typeof obj.item === "object" &&
    (obj.item as Record<string, unknown>).type === "mcp_tool_call"
  ) {
    const item = obj.item as Record<string, unknown>;
    const pos = typeof item.id === "string" ? state.toolItemIndex.get(item.id) : undefined;
    const call = pos !== undefined ? state.toolCalls[pos] : typeof item.id!=="string" ? state.toolCalls.at(-1) : undefined;
    const errObj = item.error && typeof item.error === "object" ? (item.error as Record<string, unknown>) : undefined;
    const declined=item.status==="declined";
    if (declined) state.permissionDenials.push({toolName:call?.toolName ?? "mcp_tool",detail:call?.summary || "操作被拒绝"});
    const isError = declined || item.status === "failed" || Boolean(errObj);
    const reason = errObj && typeof errObj.message === "string" ? firstLine(errObj.message) : "执行失败";
    if (isError) markToolCallFailed(call, reason);
    emit?.({
      type: "tool_result",
      agent: "codex",
      toolName: call?.toolName,
      summary: isError ? reason : "完成",
      isError,
    });
    return;
  }

  if (type === "error" && typeof obj.message === "string") {
    state.errorMessage = obj.message;
    emit?.({ type: "error", agent: "codex", message: obj.message });
    return;
  }

  if (type === "turn.completed") {
    state.completed = true;
    if (!state.turnFailed) state.errorMessage = undefined;
    state.usage = addUsage(state.usage, codexUsage(obj.usage));
    return;
  }

  if (type === "turn.failed") {
    state.turnFailed = true;
    const errObj = (obj.error ?? {}) as Record<string, unknown>;
    const msg = typeof errObj.message === "string" && errObj.message.trim() ? errObj.message : "Codex turn failed";
    state.errorMessage = msg;
    emit?.({ type: "error", agent: "codex", message: msg });
  }
}

/** TOML basic string; JSON string escaping is a valid subset (handles Windows backslashes). */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function buildCodexExecArgs(params: {
  mode: "readonly" | "write";
  cwd?: string;
  addDirs?: string[];
  allowSubagents?: boolean;
  threadId?: string;
  freshSession?: boolean;
  model?: string;
  effort?: EffortLevel;
  /** Do not persist the session (one-off runs). Accepted by both `exec` and `exec resume`. */
  ephemeral?: boolean;
  /** Path of a JSON Schema file for the final answer. */
  outputSchemaPath?: string;
}): string[] {
  const extra: string[] = [
    ...(params.ephemeral ? ["--ephemeral"] : []),
    ...(params.outputSchemaPath ? ["--output-schema", params.outputSchemaPath] : []),
  ];
  const isResume = !params.freshSession && Boolean(params.threadId);
  const mappedEffort = params.effort === "max" &&
    !MODEL_CATALOG.codex.find(m => m.id === params.model)?.levels?.includes("max") ? "xhigh" : params.effort;
  const mcpArgs =
    params.allowSubagents && params.cwd
      ? buildCodexMcpArgs({ cwd: params.cwd, mode: params.mode })
      : [];

  if (isResume && params.threadId) {
    // `codex exec resume` has no --sandbox / --add-dir flags, and without an explicit policy
    // it keeps the sandbox the thread was created with: a thread started in WRITE mode would
    // stay writable after the user switches to READONLY (verified with codex-cli 0.173.0).
    // Pin the sandbox on every resumed turn through config overrides instead.
    const resumeArgs: string[] = [
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      ...mcpArgs,
      "-c",
      `sandbox_mode=${tomlString(params.mode === "readonly" ? "read-only" : "workspace-write")}`,
      ...extra,
    ];
    if (params.mode === "write" && (params.addDirs?.length ?? 0) > 0) {
      resumeArgs.push(
        "-c",
        `sandbox_workspace_write.writable_roots=[${params.addDirs!.map(tomlString).join(",")}]`
      );
    }
    if (params.model) {
      resumeArgs.push("--model", params.model);
    }
    if (mappedEffort) {
      resumeArgs.push("-c", `model_reasoning_effort="${mappedEffort}"`);
    }
    resumeArgs.push(params.threadId, "-");
    return resumeArgs;
  }

  const args: string[] = ["exec", "--json", "--skip-git-repo-check", ...mcpArgs, ...extra];
  if (params.model) {
    args.push("--model", params.model);
  }
  if (mappedEffort) {
    args.push("-c", `model_reasoning_effort="${mappedEffort}"`);
  }
  if (params.mode === "readonly") {
    args.push("--sandbox", "read-only");
  } else {
    args.push("--sandbox", "workspace-write");
    for (const dir of params.addDirs ?? []) {
      args.push("--add-dir", dir);
    }
  }
  // "-" tells codex exec to read the prompt cleanly from stdin
  args.push("-");
  return args;
}

export class CodexAdapter implements ProviderAdapter {
  public readonly id = "codex" as const;
  private threadId?: string;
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
    this.activeModel = options?.model;
    this.activeEffort = options?.effort;
    this.persistOneOffSessions = options?.persistOneOffSessions ?? false;
  }

  public restoreSession(id: string): void { this.threadId = id; }

  public getSessionId(): string | undefined {
    return this.threadId;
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
    this.threadId = undefined;
  }

  public async checkHealth(): Promise<ProviderHealth> {
    const bin = resolveCodexBinary(this.configuredBinary);
    if (!bin) {
      return {
        agent: "codex",
        available: false,
        backend: "codex CLI",
        readyMessage: "未检测到 codex 官方 CLI",
        setupHint: "npm install -g @openai/codex && codex login",
      };
    }

    try {
      const res = await probe(...directCommand(bin, ["--version"]), {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
      });
      const version = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0];
      if (res.status === 0) {
        return {
          agent: "codex",
          available: true,
          backend: "codex CLI",
          binaryPath: bin,
          version: version || "installed",
          readyMessage: `就绪 (${version || "Codex CLI"})`,
        };
      }
      return {
        agent: "codex",
        available: false,
        backend: "codex CLI",
        binaryPath: bin,
        readyMessage: `CLI 状态异常 (${version || res.status})`,
        setupHint: "请在终端运行 `codex login` 使用 ChatGPT Plus/Pro 登录",
      };
    } catch (err) {
      return {
        agent: "codex",
        available: false,
        backend: "codex CLI",
        binaryPath: bin,
        readyMessage: `无法执行 (${err instanceof Error ? err.message : String(err)})`,
        setupHint: "请在终端验证 `codex --version` 是否可用",
      };
    }
  }

  public async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
    const startTime = Date.now();
    const bin = resolveCodexBinary(this.configuredBinary);
    if (!bin) {
      const msg = "未找到官方 OpenAI Codex CLI (`codex`)。请先安装并运行 `codex login`。";
      options.onEvent?.({ type: "error", agent: "codex", message: msg });
      return {
        agent: "codex",
        ok: false,
        text: "",
        thinking: "",
        toolCalls: [],
        durationMs: Date.now() - startTime,
        error: msg,
      };
    }

    const canMountSubagents =
      options.allowSubagents === true &&
      Number(process.env.XAGENT_SUBAGENT_DEPTH || "0") === 0;
    const isResume = !options.freshSession && Boolean(this.threadId);

    const contextBlocks: string[] = [];
    if (canMountSubagents && !isResume) {
      contextBlocks.push(buildSubagentSystemHint("codex"));
    }
    const handoff = isResume
      ? options.systemContext
      : options.newSessionContext ?? options.systemContext;
    if (handoff) {
      contextBlocks.push(handoff);
    }

    const composedPrompt =
      contextBlocks.length > 0
        ? `<context_handoff>\n${contextBlocks.join("\n\n")}\n</context_handoff>\n\n${options.prompt}`
        : options.prompt;

    const model = options.modelOverride ?? this.activeModel;
    const effort = options.effortOverride ?? this.activeEffort;
    const extraDirs =
      options.mode === "write"
        ? inferExtraWritableDirs(options.prompt, options.cwd, options.addDirs)
        : [];
    // codex takes the schema as a file path only.
    const schemaDir = options.outputSchema
      ? mkdtempSync(join(tmpdir(), "xagent-codex-schema-"))
      : undefined;
    if (schemaDir) {
      writeFileSync(join(schemaDir, "schema.json"), JSON.stringify(options.outputSchema), "utf8");
    }
    const args = buildCodexExecArgs({
      mode: options.mode,
      cwd: options.cwd,
      addDirs: extraDirs,
      allowSubagents: canMountSubagents,
      threadId: this.threadId,
      freshSession: options.freshSession,
      model,
      effort,
      ephemeral: options.freshSession === true && !this.persistOneOffSessions,
      outputSchemaPath: schemaDir ? join(schemaDir, "schema.json") : undefined,
    });

    const state = createCodexParserState();

    try {
      const outcome = await runJsonlSubprocess({
        binary: bin,
        args,
        cwd: options.cwd,
        stdinText: composedPrompt,
        signal: options.signal,
        onLine: (line) => parseCodexJsonLine(line, state, options.onEvent),
      });

      const durationMs = Date.now() - startTime;

      if (outcome.aborted) {
        return {
          agent: "codex",
          modelUsed: model,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: options.freshSession ? undefined : this.threadId,
          durationMs,
          error: "已取消执行",
        };
      }

      if (state.turnFailed || state.errorMessage || outcome.exitCode !== 0 || !state.completed) {
        const errMsg =
          state.errorMessage ||
          (outcome.exitCode === 0 && !state.completed ? "客户端没有返回有效回答，缺少完成事件。" : outcome.stderr) ||
          `codex 退出码 ${outcome.exitCode ?? "unknown"}`;
        if (!state.errorMessage) {
          options.onEvent?.({ type: "error", agent: "codex", message: errMsg });
        }
        return {
          agent: "codex",
          modelUsed: model,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: options.freshSession ? undefined : this.threadId,
          durationMs,
          error: errMsg,
        };
      }

      if (state.fullText.trim() && state.threadId && !options.freshSession && !options.signal?.aborted) {
        this.threadId = state.threadId;
      }
      options.onEvent?.({
        type: "done",
        agent: "codex",
        fullText: state.fullText,
        sessionId: state.threadId ?? this.threadId,
        durationMs,
      });

      return {
        agent: "codex",
        modelUsed: model,
        ok: true,
        structured: options.outputSchema ? parseJsonLoose(state.lastMessageText) : undefined,
        // Schema consumers must never recover an earlier verdict from the transcript.
        text: options.outputSchema ? state.lastMessageText : state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        sessionId: state.threadId ?? this.threadId,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const errMsg = err instanceof Error ? err.message : String(err);
      options.onEvent?.({ type: "error", agent: "codex", message: errMsg });
      return {
        agent: "codex",
        ok: false,
        text: state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        durationMs,
        error: errMsg,
      };
    } finally {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
    }
  }
}
