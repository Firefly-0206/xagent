import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inferExtraWritableDirs, resolveAgyBinary, resolvePythonBinary } from "../config.js";
import {
  buildSubagentSystemHint,
} from "../mcp/subagent-config.js";
import { resolveAgyCliModelFlag } from "../models.js";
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
import { addUsage, agyUsage } from "./usage.js";
import { probe, trackChild, directCommand, isCmdBatchFile, killProcessSafely, runJsonlSubprocess } from "./subprocess.js";
import { parseJsonLoose } from "./structured.js";
import {
  AGY_FALLBACK_MODEL,
  AGY_GROUP_LABEL,
  agyGroupStatus,
  agyModelGroup,
  formatResetTime,
  isQuotaError,
  parseAgyUsage,
  parseQuotaReset,
  type AgyQuotaGroup,
  type AgyQuotaWindow,
} from "./quota.js";
import { firstLine, markToolCallFailed } from "./tool-summary.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT_PATH = resolve(__dirname, "../../bridges/antigravity_bridge.py");

export interface AgyCliParserState {
  conversationId?: string;
  model?: string;
  fullText: string;
  fullThinking: string;
  toolCalls: ToolCallRecord[];
  errorMessage?: string;
  /** step_index -> position in toolCalls; agy reports each tool step as ACTIVE then DONE/ERROR. */
  toolStepIndex: Map<number, number>;  /** From the final result's `denied_actions`. */
  permissionDenials: PermissionDenial[];
  usage?: TurnUsage;
  /** A parsed object the result carried (field name unconfirmed for --json-schema). */
  structured?: unknown;
}

export function createAgyCliParserState(): AgyCliParserState {
  return {
    fullText: "",
    fullThinking: "",
    toolCalls: [],
    toolStepIndex: new Map(),
    permissionDenials: [],
  };
}

/** Short human summary of agy tool parameters (keys as emitted by agy 1.5.x, e.g. CommandLine, Path). */
const AGY_PATH_KEYS = new Set(["Path", "AbsolutePath", "TargetFile", "FilePath", "DirectoryPath", "SearchPath"]);

function summarizeAgyToolParams(params: unknown): string {
  if (!params || typeof params !== "object") return "";
  const rec = params as Record<string, unknown>;
  for (const key of [
    "CommandLine",
    "Command",
    "Path",
    "AbsolutePath",
    "TargetFile",
    "FilePath",
    "DirectoryPath",
    "Query",
    "Pattern",
    "SearchPath",
    "Url",
  ]) {
    const v = rec[key];
    if (typeof v !== "string" || !v.trim()) continue;
    // For long paths the file name at the end is what matters.
    if (AGY_PATH_KEYS.has(key)) {
      const line = v.trim();
      return line.length > 100 ? `...${line.slice(-97)}` : line;
    }
    return firstLine(v, 100);
  }
  const raw = JSON.stringify(rec);
  return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

/** agy 1.5.x tool step: { step_type: "tool", step_index, state, tool_name, tool_info: { parameters, output?, error? } } */
function handleAgyToolStep(
  step: Record<string, unknown>,
  state: AgyCliParserState,
  emit?: (ev: StreamEvent) => void
): void {
  const info =
    step.tool_info && typeof step.tool_info === "object"
      ? (step.tool_info as Record<string, unknown>)
      : {};
  const toolName =
    typeof step.tool_name === "string"
      ? step.tool_name
      : typeof info.name === "string"
      ? info.name
      : "tool";
  const stepIndex = typeof step.step_index === "number" ? step.step_index : undefined;

  // Record the call once, on whichever of ACTIVE / DONE / ERROR arrives first.
  let callPos = stepIndex !== undefined ? state.toolStepIndex.get(stepIndex) : undefined;
  if (callPos === undefined) {
    const summary = summarizeAgyToolParams(info.parameters);
    callPos = state.toolCalls.push({ toolName, summary }) - 1;
    if (stepIndex !== undefined) state.toolStepIndex.set(stepIndex, callPos);
    emit?.({ type: "tool_call", agent: "agy", toolName, summary });
  }

  if (step.state === "ERROR") {
    const err =
      info.error && typeof info.error === "object" ? (info.error as Record<string, unknown>) : {};
    const reason = typeof err.message === "string" ? firstLine(err.message) : "执行失败";
    markToolCallFailed(state.toolCalls[callPos], reason);
    emit?.({ type: "tool_result", agent: "agy", toolName, summary: reason, isError: true });
  } else if (step.state === "DONE") {
    const out = typeof info.output === "string" ? firstLine(info.output) : "";
    emit?.({ type: "tool_result", agent: "agy", toolName, summary: out || "完成" });
  }
}

/**
 * agy's plan mode (our readonly mode) has two ways of ending a turn without an answer:
 * - a denied terminal command ends the turn at once, reported as SUCCESS. The reply is empty,
 *   or only the opening line written before the command ("I'll start by inspecting ...");
 * - for requests that sound like work, it writes a plan (`implementation_plan.md`, `plan.md`)
 *   into its own data folder and stops to wait for an approval that never comes in print mode.
 * Both recover when the same conversation is nudged once (verified with agy 1.5).
 * A run that was asked for structured output and returned none is nudged as well.
 */
export function agyReadonlyNudge(
  result: Pick<RunTurnResult, "ok" | "text" | "toolCalls" | "permissionDenials" | "structured">,
  wantsStructured = false
): string | undefined {
  if (!result.ok) return undefined;
  // A denial always ends the turn in plan mode, whatever was said before it.
  if ((result.permissionDenials?.length ?? 0) > 0) {
    return [
      "上一步的终端命令被只读模式拒绝了，本轮因此中断。",
      "这是只读任务：不要再执行任何终端命令，改用读取文件、列出目录、搜索代码这类只读工具，然后直接在回复中给出完整结果。",
    ].join("\n");
  }
  // The plan goes into agy's own data folder (brain/<conversation>/), named implementation_plan.md
  // or plan.md depending on the model; plan mode cannot write into the workspace.
  if (result.toolCalls.some((c) => /[\\/]brain[\\/][^\\/]+[\\/][^\\/]*\.md\b/i.test(c.summary))) {
    return [
      "当前是只读模式，不会有人批准执行，也不要修改任何文件。",
      "请不要等待批准：把完整的回答（如果是计划，就把计划全文）直接写在回复中。",
    ].join("\n");
  }
  if (wantsStructured && result.structured === undefined) {
    return "请按要求的 JSON 结构给出最终结果：只输出一个符合该结构的 JSON 对象，不要附加其他文字。";
  }
  return undefined;
}

export function buildAgyPermissionArgs(mode: PermissionMode): string[] {
  if (mode === "readonly") {
    // No auto-approval: in print mode agy then denies any command or edit outright
    // (reported back in `denied_actions`) instead of waiting for a prompt.
    return ["--mode", "plan"];
  }
  // --sandbox adds agy's terminal restrictions; note it does NOT confine file writes to the
  // workspace on Windows (verified with agy 1.5.27), so it is defence in depth only.
  return ["--mode", "accept-edits", "--sandbox"];
}

export function parseAgyJsonLine(
  line: string,
  state: AgyCliParserState,
  emit?: (ev: StreamEvent) => void
): void {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  } catch {
    // Fallback if plain text line was emitted
    state.fullText += (state.fullText ? "\n" : "") + line;
    emit?.({
      type: "text",
      agent: "agy",
      text: (state.fullText === line ? "" : "\n") + line,
    });
    return;
  }

  const eventName = (obj.event ?? obj.type) as string | undefined;

  // Capture conversation_id wherever present
  const topConvId =
    (typeof obj.conversation_id === "string" ? obj.conversation_id : undefined) ??
    (typeof obj.conversationId === "string" ? obj.conversationId : undefined) ??
    (typeof obj.session_id === "string" ? obj.session_id : undefined);
  if (topConvId) {
    state.conversationId = topConvId;
  }

  if (eventName === "init" || obj.init) {
    const initObj =
      obj.init && typeof obj.init === "object"
        ? (obj.init as Record<string, unknown>)
        : obj;
    if (typeof initObj.conversation_id === "string") {
      state.conversationId = initObj.conversation_id;
    } else if (typeof initObj.conversationId === "string") {
      state.conversationId = initObj.conversationId;
    }
    if (typeof initObj.model === "string") {
      state.model = initObj.model;
    }
    emit?.({
      type: "init",
      agent: "agy",
      sessionId: state.conversationId,
      model: state.model,
    });
    return;
  }

  if (eventName === "step_update" || obj.step_update) {
    const step =
      obj.step_update && typeof obj.step_update === "object"
        ? (obj.step_update as Record<string, unknown>)
        : obj;

    // agy 1.5.x does not put conversation_id on init; it rides on every step.
    if (typeof step.conversation_id === "string") {
      state.conversationId = step.conversation_id;
    }

    if (step.step_type === "tool") {
      handleAgyToolStep(step, state, emit);
      return;
    }

    const thoughtDelta =
      typeof step.thought_delta === "string"
        ? step.thought_delta
        : typeof step.thinking_delta === "string"
        ? step.thinking_delta
        : undefined;
    if (thoughtDelta) {
      state.fullThinking += thoughtDelta;
      emit?.({ type: "thinking", agent: "agy", text: thoughtDelta });
    }

    if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
      state.fullText += step.text_delta;
      emit?.({ type: "text", agent: "agy", text: step.text_delta });
    }

    const tc = step.tool_call ?? step.tool_use;
    if (tc && typeof tc === "object") {
      const tcRec = tc as Record<string, unknown>;
      const toolName =
        typeof tcRec.name === "string"
          ? tcRec.name
          : typeof tcRec.tool === "string"
          ? tcRec.tool
          : "tool";
      const rawArgs = tcRec.args ?? tcRec.input;
      const summary =
        rawArgs && typeof rawArgs === "object"
          ? JSON.stringify(rawArgs).slice(0, 100)
          : "";
      state.toolCalls.push({ toolName, summary });
      emit?.({ type: "tool_call", agent: "agy", toolName, summary });
    }
    return;
  }

  if (eventName === "result" || obj.result !== undefined) {
    const resObj =
      obj.result && typeof obj.result === "object"
        ? (obj.result as Record<string, unknown>)
        : obj;

    if (typeof resObj.conversation_id === "string") {
      state.conversationId = resObj.conversation_id;
    }
    state.usage = agyUsage(resObj.usage) ?? state.usage;

    if (
      resObj.is_error === true ||
      typeof resObj.error === "string" ||
      (typeof resObj.status === "string" &&
        resObj.status !== "SUCCESS" &&
        resObj.status !== "OK")
    ) {
      const msg =
        typeof resObj.error === "string"
          ? resObj.error
          : `Antigravity CLI 执行状态异常 (${String(resObj.status ?? "ERROR")})`;
      state.errorMessage = msg;
      emit?.({ type: "error", agent: "agy", message: msg });
      return;
    }

    // Where agy puts a --json-schema answer is unverified (quota ran out while probing):
    // take an object field if one is there, else the adapter parses the response text.
    for (const key of ["structured_output", "structured_response", "output_json", "json"]) {
      const v = resObj[key];
      if (v && typeof v === "object") {
        state.structured = v;
        break;
      }
    }

    // Actions agy refused for lack of permission (e.g. commands in READONLY): make them visible.
    const denied = Array.isArray(resObj.denied_actions) ? resObj.denied_actions : [];
    for (const item of denied) {
      const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const label =
        typeof rec.display_name === "string"
          ? rec.display_name
          : typeof rec.action === "string"
          ? rec.action
          : "action";
      const summary = `已被权限拦截: ${label}`;
      state.permissionDenials.push({
        toolName: label,
        detail: typeof rec.action === "string" ? rec.action : label,
      });
      state.toolCalls.push({ toolName: "permission_denied", summary, isError: true });
      emit?.({ type: "tool_result", agent: "agy", toolName: "permission_denied", summary, isError: true });
    }

    const fallbackText =
      typeof resObj.response === "string"
        ? resObj.response
        : typeof resObj.text === "string"
        ? resObj.text
        : typeof resObj.output === "string"
        ? resObj.output
        : typeof obj.result === "string"
        ? obj.result
        : undefined;

    if (fallbackText && state.fullText.trim().length === 0) {
      state.fullText = fallbackText;
      emit?.({ type: "text", agent: "agy", text: fallbackText });
    }
    return;
  }

  if (eventName === "error" && typeof obj.message === "string") {
    state.errorMessage = obj.message;
    emit?.({ type: "error", agent: "agy", message: obj.message });
  }
}

interface DaemonHandle {
  child: ChildProcessWithoutNullStreams;
  mode: PermissionMode;
  cwd: string;
  model?: string;
  effort?: EffortLevel;
  sessionId?: string;
}

function shutdownDaemon(handle: DaemonHandle): void {
  try {
    handle.child.stdin.write(JSON.stringify({ cmd: "shutdown" }) + "\n");
  } catch {
    // ignore
  }
  killProcessSafely(handle.child);
}

function hasGeminiApiKey(): boolean {
  return Boolean(
    process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim()
  );
}

function getAgyInstallCommand(): string {
  return process.platform === "win32"
    ? "irm https://antigravity.google/cli/install.ps1 | iex  （安装后运行一次 agy 登录 Google 订阅账号）"
    : "curl -fsSL https://antigravity.google/cli/install.sh | bash && agy";
}

export class AntigravityAdapter implements ProviderAdapter {
  public readonly id = "agy" as const;
  private daemon?: DaemonHandle;
  private sessionId?: string;
  private readonly configuredAgyBinary?: string;
  private readonly configuredPythonBinary?: string;
  private activeModel?: string;
  private activeEffort?: EffortLevel;
  private readonly persistOneOffSessions: boolean;

  constructor(options?: {
    agyBinaryPath?: string;
    pythonBinaryPath?: string;
    model?: string;
    effort?: EffortLevel;
    persistOneOffSessions?: boolean;
    autoSwitchModelOnQuota?: boolean;
  }) {
    this.configuredAgyBinary = options?.agyBinaryPath;
    this.configuredPythonBinary = options?.pythonBinaryPath;
    this.activeModel = options?.model;
    this.activeEffort = options?.effort;
    this.persistOneOffSessions = options?.persistOneOffSessions ?? false;
    this.autoSwitchModelOnQuota = options?.autoSwitchModelOnQuota ?? true;
  }

  private readonly autoSwitchModelOnQuota: boolean;
  /** Set when a model group ran out: runs that would use it go to `model` until `until`. */
  private quotaSwitch?: { from: AgyQuotaGroup; model: string; until?: Date };
  private usageCache?: { at: number; windows: AgyQuotaWindow[] };

  /** `agy usage`, parsed; cached briefly. Undefined when agy cannot report it. */
  private async readAgyUsage(agyBin: string, maxAgeMs = 60_000): Promise<AgyQuotaWindow[] | undefined> {
    if (this.usageCache && Date.now() - this.usageCache.at < maxAgeMs) {
      return this.usageCache.windows;
    }
    const stdout = await new Promise<string | undefined>((done) => {
      execFile(
        ...directCommand(agyBin, ["usage"]),
        { encoding: "utf8", timeout: 20_000, windowsHide: true },
        (err, out) => done(err ? undefined : String(out))
      );
    });
    if (stdout === undefined) return undefined;
    const windows = parseAgyUsage(stdout);
    if (windows.length === 0) return undefined;
    this.usageCache = { at: Date.now(), windows };
    return windows;
  }

  public async getRemainingQuotaPct(): Promise<number | undefined> {
    const bin = resolveAgyBinary(this.configuredAgyBinary);
    if (!bin) return undefined;
    const windows = await this.readAgyUsage(bin, 30_000);
    if (!windows) return undefined;
    const model = resolveAgyCliModelFlag(this.activeModel, this.activeEffort).modelArg ?? this.activeModel;
    const group = agyModelGroup(model);
    if (!group) return undefined;
    const remaining = (g: AgyQuotaGroup) => {
      const values = windows.flatMap(w => w.group === g && w.remainingPct !== undefined ? [w.remainingPct] : []);
      return values.length ? Math.min(...values) : undefined;
    };
    const alternative = remaining(group === "gemini" ? "claude-gpt" : "gemini");
    if (this.quotaSwitch?.from === group && (!this.quotaSwitch.until || this.quotaSwitch.until.getTime() > Date.now())) {
      return alternative;
    }
    const own = remaining(group);
    return own === 0 && this.autoSwitchModelOnQuota && alternative ? alternative : own;
  }

  /** Human-readable quota lines for /status and /doctor. */
  public async getQuotaSummary(): Promise<string | undefined> {
    const agyBin = resolveAgyBinary(this.configuredAgyBinary);
    if (!agyBin) return undefined;
    const windows = await this.readAgyUsage(agyBin, 30_000);
    if (!windows) return undefined;
    const lines = (Object.keys(AGY_GROUP_LABEL) as AgyQuotaGroup[]).map((group) => {
      const own = windows.filter((w) => w.group === group && w.remainingPct !== undefined);
      if (own.length === 0) return undefined;
      const status = agyGroupStatus(windows, group);
      const parts = own.map((w) => `${w.window} ${w.remainingPct}%`).join("，");
      const tail = status.exhausted ? `：已用完，${formatResetTime(status.resetsAt)}` : "";
      return `${AGY_GROUP_LABEL[group]} 剩余 ${parts}${tail}`;
    });
    if (this.quotaSwitch) {
      lines.push(
        `已自动改用 ${this.quotaSwitch.model}（${AGY_GROUP_LABEL[this.quotaSwitch.from]} 额度用完期间）`
      );
    }
    return lines.filter(Boolean).join("\n") || undefined;
  }

  /**
   * When the model group a run needs is out of quota and the other group is not, run on the
   * other group instead, once per failure, and keep doing so until the reset time.
   */
  private async runWithQuotaSwitch(agyBin: string, options: RunTurnOptions): Promise<RunTurnResult> {
    if (!this.autoSwitchModelOnQuota) {
      return this.runViaAgyCliReadonlyAware(agyBin, options);
    }
    const requested = options.modelOverride ?? this.activeModel;
    const effort = options.effortOverride ?? this.activeEffort;
    const group = agyModelGroup(resolveAgyCliModelFlag(requested, effort).modelArg ?? requested);

    if (this.quotaSwitch?.until && this.quotaSwitch.until.getTime() <= Date.now()) {
      this.quotaSwitch = undefined;
    }
    if (this.quotaSwitch && group === this.quotaSwitch.from) {
      return this.runSwitched(agyBin, options, this.quotaSwitch);
    }

    const first = await this.runViaAgyCliReadonlyAware(agyBin, options);
    if (first.ok || !isQuotaError(first.error) || !group || options.signal?.aborted) {
      return first;
    }
    const windows = await this.readAgyUsage(agyBin, 0);
    if (!windows) return first;
    const other: AgyQuotaGroup = group === "gemini" ? "claude-gpt" : "gemini";
    const mine = agyGroupStatus(windows, group);
    const theirs = agyGroupStatus(windows, other);
    // Switch only when the table confirms this group is out and the other one is not.
    if (!mine.exhausted || !theirs.known || theirs.exhausted) {
      return first;
    }
    this.quotaSwitch = {
      from: group,
      model: AGY_FALLBACK_MODEL[other],
      until: mine.resetsAt ?? parseQuotaReset(first.error ?? "") ?? new Date(Date.now() + 30 * 60_000),
    };
    const second = await this.runSwitched(agyBin, options, this.quotaSwitch);
    return {
      ...second,
      durationMs: first.durationMs + second.durationMs,
      usage: addUsage(first.usage, second.usage),
    };
  }

  private runSwitched(
    agyBin: string,
    options: RunTurnOptions,
    sw: { from: AgyQuotaGroup; model: string; until?: Date }
  ): Promise<RunTurnResult> {
    options.onEvent?.({
      type: "thinking",
      agent: "agy",
      text: `\n[xagent] agy 的 ${AGY_GROUP_LABEL[sw.from]} 模型额度已用完（${formatResetTime(sw.until)}），本次改用 ${sw.model}。\n`,
    });
    return this.runViaAgyCliReadonlyAware(agyBin, { ...options, modelOverride: sw.model });
  }

  /**
   * agy has no "don't save" flag, so one-off conversations are deleted right after the run.
   * Only the id this run created is targeted; `clean` refuses unknown ids.
   */
  private discardConversation(agyBin: string, conversationId: string): void {
    if (conversationId === this.sessionId) return;
    try {
      execFile(...directCommand(agyBin, ["conversations", "clean", "--yes", conversationId]), {
        timeout: 15000, windowsHide: true,
      }, () => { /* best effort */ });
    } catch {
      // best effort
    }
  }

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
    if (this.daemon) {
      shutdownDaemon(this.daemon);
      this.daemon = undefined;
    }
  }

  private async checkPythonSdk(pythonBin: string): Promise<{ ok: boolean; version?: string }> {
    if (!existsSync(BRIDGE_SCRIPT_PATH)) return { ok: false };
    try {
      const res = await probe(pythonBin, [BRIDGE_SCRIPT_PATH, "--check"], {
        encoding: "utf8",
        timeout: 6000,
        windowsHide: true,
      });
      const firstLine = (res.stdout || "").trim().split(/\r?\n/)[0];
      if (firstLine) {
        const parsed = JSON.parse(firstLine) as { ok?: boolean; version?: string };
        if (parsed.ok) {
          return { ok: true, version: parsed.version };
        }
      }
    } catch {
      // ignore
    }
    return { ok: false };
  }

  public async checkHealth(): Promise<ProviderHealth> {
    // 1. PRIORITY 1: Official `agy` CLI (binds directly to personal Antigravity / Google AI subscription via browser OAuth!)
    const agyBin = resolveAgyBinary(this.configuredAgyBinary);
    if (agyBin) {
      try {
        const res = await probe(...directCommand(agyBin, ["--version"]), {
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
        });
        const version = (res.stdout || res.stderr || "").trim().split(/\r?\n/)[0];
        if (res.status === 0) {
          return {
            agent: "agy",
            available: true,
            backend: "agy CLI · 订阅额度",
            binaryPath: agyBin,
            version: version || "installed",
            readyMessage: `就绪 (${version || "agy CLI"} · 复用订阅登录态)`,
          };
        }
      } catch {
        // fall through
      }
    }

    if (this.configuredAgyBinary) {
      return { agent: "agy", available: false, backend: "agy CLI",
        readyMessage: "指定的 agy CLI 不可用，请检查配置路径和执行权限。" };
    }
    // 2. PRIORITY 2: Official `google-antigravity` Python SDK (requires GEMINI_API_KEY)
    const pythonBin = resolvePythonBinary(this.configuredPythonBinary);
    const sdkInstalled = pythonBin ? await this.checkPythonSdk(pythonBin) : { ok: false };

    if (pythonBin && sdkInstalled.ok && hasGeminiApiKey()) {
      return {
        agent: "agy",
        available: true,
        backend: "google-antigravity SDK · API Key",
        binaryPath: pythonBin,
        version: sdkInstalled.version ?? "installed",
        readyMessage: `就绪 (SDK ${sdkInstalled.version ?? ""} + GEMINI_API_KEY)`.trim(),
      };
    }

    if (sdkInstalled.ok && !hasGeminiApiKey()) {
      return {
        agent: "agy",
        available: false,
        backend: "agy CLI",
        readyMessage:
          "未安装 agy 官方 CLI（注：Python SDK 仅支持 GEMINI_API_KEY，调用应用内订阅额度请安装 agy CLI）",
        setupHint: getAgyInstallCommand(),
      };
    }

    return {
      agent: "agy",
      available: false,
      backend: "agy CLI",
      readyMessage: "未检测到 agy 官方 CLI（用于复用 Antigravity 个人订阅额度）",
      setupHint: getAgyInstallCommand(),
    };
  }

  private async runViaAgyCli(
    agyBin: string,
    options: RunTurnOptions,
    internal: { continueConversation?: string; keepConversation?: boolean } = {}
  ): Promise<RunTurnResult> {
    const startTime = Date.now();
    const rawModel = options.modelOverride ?? this.activeModel;
    const effort = options.effortOverride ?? this.activeEffort;
    const { modelArg, effortArg } = resolveAgyCliModelFlag(rawModel, effort);

    const canMountSubagents =
      options.allowSubagents === true &&
      Number(process.env.XAGENT_SUBAGENT_DEPTH || "0") === 0;

    const contextBlocks: string[] = [];
    // A fresh or first conversation has never seen the hint, even if an older id is cached.
    const isResume =
      Boolean(internal.continueConversation) || (!options.freshSession && Boolean(this.sessionId));
    if (canMountSubagents && !isResume) {
      contextBlocks.push(buildSubagentSystemHint("agy"));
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

    const agyArgs: string[] = ["--output-format", "stream-json", ...buildAgyPermissionArgs(options.mode)];

    const resumeId = internal.continueConversation ?? (!options.freshSession ? this.sessionId : undefined);
    if (resumeId) {
      agyArgs.push("--conversation", resumeId);
    }
    if (modelArg) {
      agyArgs.push("--model", modelArg);
    }
    if (effortArg) {
      agyArgs.push("--effort", effortArg);
    }

    const extraDirs = inferExtraWritableDirs(
      options.prompt,
      options.cwd,
      options.addDirs
    );
    for (const dir of extraDirs) {
      agyArgs.push("--add-dir", dir);
    }


    // For .cmd wrappers or huge prompts, pipe via stdin to avoid Windows cmd.exe escaping/length limits
    const useStdinPipe = isCmdBatchFile(agyBin) || composedPrompt.length > 16000;
    let stdinText: string | undefined;
    if (useStdinPipe) {
      agyArgs.push("-p", "请严格按照标准输入中给出的上下文与用户指令执行。");
      stdinText = composedPrompt;
    } else {
      agyArgs.push("-p", composedPrompt);
    }

    // agy accepts the schema inline or as a path; a file avoids quoting it through cmd.exe.
    const schemaDir = options.outputSchema
      ? mkdtempSync(join(tmpdir(), "xagent-agy-schema-"))
      : undefined;
    if (schemaDir) {
      const schemaPath = join(schemaDir, "schema.json");
      writeFileSync(schemaPath, JSON.stringify(options.outputSchema), "utf8");
      agyArgs.push("--json-schema", schemaPath);
    }

    const state = createAgyCliParserState();
    options.onEvent?.({
      type: "init",
      agent: "agy",
      sessionId: resumeId,
      model: modelArg ?? "agy",
    });

    try {
      const outcome = await runJsonlSubprocess({
        binary: agyBin,
        args: agyArgs,
        cwd: options.cwd,
        stdinText,
        env: {
          XAGENT_SUBAGENTS_DISABLED: canMountSubagents ? "0" : "1",
          XAGENT_PARENT_MODE: options.mode,
          XAGENT_WORK_CWD: options.cwd,
          XAGENT_AGY_PROJECT: options.cwd,
        },
        signal: options.signal,
        onLine: (line) => parseAgyJsonLine(line, state, options.onEvent),
      });

      const durationMs = Date.now() - startTime;
      if (state.conversationId && !options.freshSession) {
        this.sessionId = state.conversationId;
      }

      const resolvedModel = state.model ?? modelArg;

      if (outcome.aborted) {
        return {
          agent: "agy",
          modelUsed: resolvedModel,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: state.conversationId ?? resumeId,
          durationMs,
          error: "已取消执行",
        };
      }

      if (state.errorMessage || outcome.exitCode !== 0) {
        const msg =
          state.errorMessage ||
          outcome.stderr ||
          `agy CLI 退出码 ${outcome.exitCode ?? "unknown"}`;
        if (!state.errorMessage) {
          options.onEvent?.({ type: "error", agent: "agy", message: msg });
        }
        return {
          agent: "agy",
          modelUsed: resolvedModel,
          ok: false,
          text: state.fullText,
          thinking: state.fullThinking,
          toolCalls: state.toolCalls,
          permissionDenials: state.permissionDenials,
          usage: state.usage,
          sessionId: state.conversationId ?? resumeId,
          durationMs,
          error: msg,
        };
      }

      options.onEvent?.({
        type: "done",
        agent: "agy",
        fullText: state.fullText,
        sessionId: state.conversationId ?? resumeId,
        durationMs,
      });

      return {
        agent: "agy",
        modelUsed: resolvedModel,
        ok: true,
        structured: options.outputSchema
          ? state.structured ?? parseJsonLoose(state.fullText)
          : undefined,
        text: state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        sessionId: state.conversationId ?? resumeId,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const msg = err instanceof Error ? err.message : String(err);
      options.onEvent?.({ type: "error", agent: "agy", message: msg });
      return {
        agent: "agy",
        modelUsed: modelArg,
        ok: false,
        text: state.fullText,
        thinking: state.fullThinking,
        toolCalls: state.toolCalls,
        permissionDenials: state.permissionDenials,
        usage: state.usage,
        durationMs,
        error: msg,
      };
    } finally {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
      if (
        !internal.keepConversation &&
        options.freshSession &&
        !this.persistOneOffSessions &&
        state.conversationId
      ) {
        this.discardConversation(agyBin, state.conversationId);
      }
    }
  }

  /** Run through the CLI; in readonly mode nudge once if plan mode ended the turn without an answer. */
  private async runViaAgyCliReadonlyAware(agyBin: string, options: RunTurnOptions): Promise<RunTurnResult> {
    if (options.mode !== "readonly") {
      return this.runViaAgyCli(agyBin, options);
    }
    const discard = options.freshSession === true && !this.persistOneOffSessions;
    const first = await this.runViaAgyCli(agyBin, options, { keepConversation: true });
    try {
      const nudge = agyReadonlyNudge(first, options.outputSchema !== undefined);
      if (!nudge || !first.sessionId || options.signal?.aborted) {
        return first;
      }
      options.onEvent?.({
        type: "thinking",
        agent: "agy",
        text: "\n[xagent] agy 在只读模式下没有给出完整回答（命令被拒、在等待批准或缺少结构化结果），已在同一对话中自动续一轮。\n",
      });
      const second = await this.runViaAgyCli(
        agyBin,
        {
          ...options,
          prompt: nudge,
          systemContext: undefined,
          newSessionContext: undefined,
          allowSubagents: false,
        },
        { continueConversation: first.sessionId, keepConversation: true }
      );
      return {
        ...second,
        text: second.ok || second.text.trim() ? second.text : first.text,
        thinking: [first.thinking, second.thinking].filter(Boolean).join("\n"),
        toolCalls: [...first.toolCalls, ...second.toolCalls],
        priorPermissionDenials: first.permissionDenials,
        permissionDenials: [...(first.permissionDenials ?? []), ...(second.permissionDenials ?? [])],
        sessionId: second.sessionId ?? first.sessionId,
        durationMs: first.durationMs + second.durationMs,
        usage: addUsage(first.usage, second.usage),
      };
    } finally {
      if (discard && first.sessionId) {
        this.discardConversation(agyBin, first.sessionId);
      }
    }
  }

  /**
   * Reuse the persistent daemon (which holds the native SDK conversation) when its launch
   * parameters still match; otherwise replace it, which necessarily starts a new conversation.
   */
  private async ensureDaemon(
    pythonBin: string,
    mode: PermissionMode,
    cwd: string,
    model?: string,
    effort?: EffortLevel,
    systemContextForNewSession?: string,
    signal?: AbortSignal
  ): Promise<{ handle: DaemonHandle; spawnedNow: boolean }> {
    if (
      this.daemon &&
      !this.daemon.child.killed &&
      this.daemon.child.exitCode === null &&
      this.daemon.child.signalCode === null &&
      this.daemon.mode === mode &&
      this.daemon.cwd === cwd &&
      this.daemon.model === model &&
      this.daemon.effort === effort
    ) {
      return { handle: this.daemon, spawnedNow: false };
    }

    await this.resetSession();
    const handle = await this.spawnDaemon(
      pythonBin,
      mode,
      cwd,
      model,
      effort,
      systemContextForNewSession,
      signal
    );
    this.daemon = handle;
    this.sessionId = handle.sessionId;
    return { handle, spawnedNow: true };
  }

  /** Start a bridge daemon without touching the adapter's persistent session state. */
  private async spawnDaemon(
    pythonBin: string,
    mode: PermissionMode,
    cwd: string,
    model?: string,
    effort?: EffortLevel,
    systemContext?: string,
    signal?: AbortSignal
  ): Promise<DaemonHandle> {
    if (signal?.aborted) throw Error("已取消执行");
    const args = [BRIDGE_SCRIPT_PATH, "--daemon", "--mode", mode, "--cwd", cwd];
    const resolved = resolveAgyCliModelFlag(model, effort);
    if (resolved.modelArg) args.push("--model", resolved.modelArg);
    if (resolved.effortArg) args.push("--effort", resolved.effortArg);
    if (systemContext) {
      args.push("--system", systemContext);
    }

    const child = spawn(pythonBin, args, {
      detached: process.platform !== "win32",
      cwd,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    trackChild(child);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => killProcessSafely(child));

    let readySessionId: string | undefined;
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = "";
      let errBuf = "";
      const onAbort = () => onError(new Error("已取消执行"));
      const timer = setTimeout(() => onError(new Error("Antigravity SDK 启动超时")), 30_000);

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        child.stdout.off("data", onData);
        child.stderr.off("data", onErr);
        child.off("close", onClose);
        child.off("error", onError);
      };

      const onData = (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          try {
            const msg = JSON.parse(line) as {
              type?: string;
              sessionId?: string;
              message?: string;
            };
            if (msg.type === "ready") {
              readySessionId = msg.sessionId;
              cleanup();
              resolveReady();
              return;
            } else if (msg.type === "error") {
              onError(new Error(msg.message || "Antigravity SDK 启动失败"));
              return;
            }
          } catch {
            // ignore non-json banner
          }
        }
      };

      const onErr = (chunk: string) => {
        errBuf = (errBuf + chunk).slice(-65536);
      };

      const onClose = (code: number | null) => {
        cleanup();
        rejectReady(
          new Error(errBuf.trim() || `Antigravity SDK 进程退出 (code ${code ?? "unknown"})`)
        );
      };

      const onError = (err: Error) => {
        cleanup();
        killProcessSafely(child);
        rejectReady(err);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", onData);
      child.stderr.on("data", onErr);
      child.on("close", onClose);
      child.on("error", onError);
    });

    const handle: DaemonHandle = {
      child,
      mode,
      cwd,
      model,
      effort,
      sessionId: readySessionId,
    };
    return handle;
  }

  private async runViaPythonSdk(
    pythonBin: string,
    options: RunTurnOptions
  ): Promise<RunTurnResult> {
    const startTime = Date.now();
    const model = options.modelOverride ?? this.activeModel;
    const effort = options.effortOverride ?? this.activeEffort;
    // One-off runs (council / review / team) get their own short-lived daemon so they never
    // tear down the user's ongoing conversation, and parallel runs never kill each other.
    const ephemeral = options.freshSession === true;

    let handle: DaemonHandle;
    let spawnedNow: boolean;
    try {
      if (ephemeral) {
        handle = await this.spawnDaemon(
          pythonBin,
          options.mode,
          options.cwd,
          model,
          effort,
          options.systemContext,
          options.signal
        );
        spawnedNow = true;
      } else {
        ({ handle, spawnedNow } = await this.ensureDaemon(
          pythonBin,
          options.mode,
          options.cwd,
          model,
          effort,
          options.newSessionContext ?? options.systemContext,
          options.signal
        ));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      options.onEvent?.({ type: "error", agent: "agy", message: msg });
      return {
        agent: "agy",
        modelUsed: model,
        ok: false,
        text: "",
        thinking: "",
        toolCalls: [],
        durationMs: Date.now() - startTime,
        error: msg,
      };
    }

    // A just-spawned daemon already received the context as system instructions.
    const composedPrompt =
      options.systemContext && !spawnedNow
        ? `<context_handoff>\n${options.systemContext}\n</context_handoff>\n\n${options.prompt}`
        : options.prompt;

    try {
      return await this.chatOnDaemon(handle, composedPrompt, options, model, startTime);
    } finally {
      if (ephemeral) shutdownDaemon(handle);
    }
  }

  private chatOnDaemon(
    handle: DaemonHandle,
    composedPrompt: string,
    options: RunTurnOptions,
    model: string | undefined,
    startTime: number
  ): Promise<RunTurnResult> {
    const isPersistent = () => handle === this.daemon;
    const sessionId = handle.sessionId;

    return new Promise<RunTurnResult>((resolveTurn) => {
      let buf = "";
      let fullText = "";
      let fullThinking = "";
      const toolCalls: ToolCallRecord[] = [];

      const cleanup = () => {
        handle.child.stdout.off("data", onData);
        handle.child.off("close", onClose);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        cleanup();
        // The SDK cannot cancel mid-turn, so the daemon (and its conversation) must go.
        if (isPersistent()) {
          void this.resetSession();
        } else {
          shutdownDaemon(handle);
        }
        resolveTurn({
          agent: "agy",
          modelUsed: model,
          ok: false,
          text: fullText,
          thinking: fullThinking,
          toolCalls,
          sessionId,
          durationMs: Date.now() - startTime,
          error: "已取消执行",
        });
      };

      const handleLine = (line: string) => {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
          if (!ev || typeof ev !== "object") return;
        } catch {
          return;
        }

        if (ev.type === "init") {
          options.onEvent?.({
            type: "init",
            agent: "agy",
            sessionId,
            model: model ?? "antigravity",
          });
        } else if (ev.type === "thinking" && typeof ev.text === "string") {
          fullThinking += ev.text;
          options.onEvent?.({ type: "thinking", agent: "agy", text: ev.text });
        } else if (ev.type === "text" && typeof ev.text === "string") {
          fullText += ev.text;
          options.onEvent?.({ type: "text", agent: "agy", text: ev.text });
        } else if (ev.type === "tool_call" && typeof ev.toolName === "string") {
          const summary = typeof ev.summary === "string" ? ev.summary : "";
          toolCalls.push({ toolName: ev.toolName, summary });
          options.onEvent?.({
            type: "tool_call",
            agent: "agy",
            toolName: ev.toolName,
            summary,
          });
        } else if (ev.type === "done") {
          cleanup();
          const durationMs = Date.now() - startTime;
          options.onEvent?.({
            type: "done",
            agent: "agy",
            fullText,
            sessionId,
            durationMs,
          });
          resolveTurn({
            agent: "agy",
            modelUsed: model,
            ok: true,
            text: fullText,
            thinking: fullThinking,
            toolCalls,
            sessionId,
            durationMs,
          });
        } else if (ev.type === "error") {
          cleanup();
          const msg = typeof ev.message === "string" ? ev.message : "Antigravity 执行出错";
          options.onEvent?.({ type: "error", agent: "agy", message: msg });
          resolveTurn({
            agent: "agy",
            modelUsed: model,
            ok: false,
            text: fullText,
            thinking: fullThinking,
            toolCalls,
            sessionId,
            durationMs: Date.now() - startTime,
            error: msg,
          });
        }
      };

      const onData = (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, "").trim();
          buf = buf.slice(idx + 1);
          if (line.length > 0) {
            handleLine(line);
          }
          idx = buf.indexOf("\n");
        }
      };

      const onClose = () => {
        cleanup();
        if (isPersistent()) {
          // The native conversation died with the process; the next turn starts a new one.
          this.daemon = undefined;
          this.sessionId = undefined;
        }
        resolveTurn({
          agent: "agy",
          modelUsed: model,
          ok: false,
          text: fullText,
          thinking: fullThinking,
          toolCalls,
          durationMs: Date.now() - startTime,
          error: "Antigravity SDK 进程意外关闭",
        });
      };

      if (options.signal?.aborted) return onAbort();
      if (handle.child.exitCode !== null || handle.child.signalCode !== null) return onClose();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      handle.child.stdout.on("data", onData);
      handle.child.on("close", onClose);
      handle.child.stdin.write(
        JSON.stringify({ cmd: "chat", prompt: composedPrompt }) + "\n",
        "utf8"
      );
    });
  }

  public async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
    const startTime = Date.now();

    // 1. Prefer `agy` CLI so personal Antigravity subscription quota works without any API key
    const agyBin = resolveAgyBinary(this.configuredAgyBinary);
    if (agyBin) {
      return this.runWithQuotaSwitch(agyBin, options);
    }

    if (this.configuredAgyBinary) {
      const error = "指定的 agy CLI 不可用，请检查配置路径和执行权限。";
      options.onEvent?.({ type: "error", agent: "agy", message: error });
      return { agent: "agy", ok: false, text: "", thinking: "", toolCalls: [], durationMs: Date.now() - startTime, error };
    }
    // 2. Fall back to Python SDK only if GEMINI_API_KEY is configured
    const pythonBin = resolvePythonBinary(this.configuredPythonBinary);
    if (pythonBin && hasGeminiApiKey() && (await this.checkPythonSdk(pythonBin)).ok) {
      return this.runViaPythonSdk(pythonBin, options);
    }

    const msg = [
      "要复用 Antigravity 应用内个人订阅额度（免 API Key），需要安装官方 `agy` CLI 并登录 Google 账号：",
      `  1. 在 PowerShell 运行安装命令：${
        process.platform === "win32"
          ? "irm https://antigravity.google/cli/install.ps1 | iex"
          : "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      }`,
      "  2. 在终端运行一次 `agy`，浏览器完成 Google 登录即可自动绑定订阅额度！",
      "（注：`google-antigravity` Python SDK 仅用于 GEMINI_API_KEY / Vertex AI 开发者计费模式，不读取个人订阅登录态。）",
    ].join("\n");

    options.onEvent?.({ type: "error", agent: "agy", message: msg });
    return {
      agent: "agy",
      modelUsed: options.modelOverride ?? this.activeModel,
      ok: false,
      text: "",
      thinking: "",
      toolCalls: [],
      durationMs: Date.now() - startTime,
      error: msg,
    };
  }
}
