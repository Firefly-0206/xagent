import { UsageError } from "./cli-args.js";
import type { RunTurnResult } from "./types.js";

export async function readPrompt(prefix: string, input: AsyncIterable<Uint8Array | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of input) {
    const bytes = Buffer.from(part);
    size += bytes.length;
    if (size > 1024 * 1024) throw new UsageError("标准输入不能超过 1 MiB。");
    chunks.push(bytes);
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new UsageError("标准输入需要 UTF-8 文本。"); }
  if (!text.trim() || text.includes("\0")) throw new UsageError("标准输入为空或不是文本。");
  return prefix ? prefix + "\n\n" + text : text;
}

// Only expose the public answer, never the provider's reasoning, session or raw events.
export function answerJson(result: RunTurnResult, cancelled: boolean, notes: string[]): string {
  const { agent, modelUsed, text, usage, durationMs, permissionDenials } = result;
  return JSON.stringify({
    ok: !cancelled && result.ok, agent, model: modelUsed ?? null, text,
    error: cancelled ? "已取消" : result.error ?? null, usage: usage ?? null, durationMs,
    permissionDenials: permissionDenials ?? [], notes,
  });
}
