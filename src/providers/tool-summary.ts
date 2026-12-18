import type { ToolCallRecord } from "../types.js";

/** First non-empty line of a tool output, trimmed to `max` characters. */
export function firstLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

/** Flatten a tool result payload (string, or an array of `{ type: "text", text }` blocks). */
export function toolOutputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) =>
        b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string"
          ? ((b as Record<string, unknown>).text as string)
          : ""
      )
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Record a failed result on its call so the finished timeline shows why it failed. */
export function markToolCallFailed(call: ToolCallRecord | undefined, reason: string): void {
  if (!call) return;
  call.isError = true;
  call.summary = call.summary ? `${call.summary} → 失败: ${reason}` : `失败: ${reason}`;
}
