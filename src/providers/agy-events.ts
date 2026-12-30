import { uniqueJson } from "./structured.js";
import type { RunTurnResult, PermissionMode, PermissionDenial, StreamEvent, ToolCallRecord, TurnUsage } from "../types.js";
import { firstLine, markToolCallFailed } from "./tool-summary.js";
import { agyUsage } from "./usage.js";

export interface AgyCliParserState {
  conversationId?: string;
  model?: string;
  completed?: boolean;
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
    if (line.includes("structured_") || line.includes("output_json") || line.includes('"json"')) {
      try { uniqueJson(line); } catch { state.errorMessage = "结构化回复含重复字段，已拒绝。"; return; }
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  } catch {
    // JSONL stdout can include startup banners. Only protocol events carry answers.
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
    state.completed = true;
    const resObj =
      obj.result && typeof obj.result === "object"
        ? (obj.result as Record<string, unknown>)
        : obj;

    if (typeof resObj.conversation_id === "string") {
      state.conversationId = resObj.conversation_id;
    }
    state.usage = agyUsage(resObj.usage) ?? state.usage;

    const denied = Array.isArray(resObj.denied_actions) ? resObj.denied_actions : [];
    for (const item of denied) {
      const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const label = typeof rec.display_name === "string" ? rec.display_name :
        typeof rec.action === "string" ? rec.action : "action";
      const summary = `已被权限拦截: ${label}`;
      state.permissionDenials.push({ toolName: label, detail: typeof rec.action === "string" ? rec.action : label });
      state.toolCalls.push({ toolName: "permission_denied", summary, isError: true });
      emit?.({ type: "tool_result", agent: "agy", toolName: "permission_denied", summary, isError: true });
    }
    if (
      resObj.is_error === true ||
      typeof resObj.error === "string" ||
      (typeof resObj.status === "string" &&
        resObj.status !== "SUCCESS" &&
        resObj.status !== "OK")
    ) {
      const msg =
        typeof resObj.error === "string" && resObj.error.trim()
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

    if (fallbackText?.trim() && fallbackText !== state.fullText) {
      const delta = state.fullText.trimEnd().endsWith(fallbackText.trimEnd()) ? "" :
        fallbackText.startsWith(state.fullText) ? fallbackText.slice(state.fullText.length) : "\n\n" + fallbackText;
      state.fullText = fallbackText;
      if (delta) emit?.({ type: "text", agent: "agy", text: delta });
    }
    return;
  }

  if (eventName === "error" && typeof obj.message === "string") {
    state.errorMessage = obj.message.trim() || "Antigravity CLI 返回错误事件。";
    emit?.({ type: "error", agent: "agy", message: obj.message });
  }
}
