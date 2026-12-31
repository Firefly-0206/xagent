/**
 * Token usage per turn, normalised across the three CLIs.
 *
 * Field meanings as reported (checked against real runs):
 * - Claude Code result `usage`: input_tokens excludes cache; cache_read_input_tokens and
 *   cache_creation_input_tokens come separately; output_tokens_details.thinking_tokens is part of
 *   the output. `total_cost_usd` is a list-price estimate, not what a subscription is billed.
 * - Codex `turn.completed.usage`: input_tokens already includes cached_input_tokens;
 *   reasoning_output_tokens is part of output_tokens.
 * - agy result `usage`: input_tokens excludes cache_read_tokens; thinking_tokens is separate from
 *   output_tokens (total_tokens = input_tokens + output_tokens).
 */
import type { TurnUsage } from "../types.js";

export type { TurnUsage };

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

function hasAny(u: TurnUsage): boolean {
  return u.inputTokens > 0 || u.outputTokens > 0 || u.costUsd !== undefined;
}

export function claudeUsage(result: Record<string, unknown>): TurnUsage | undefined {
  const u = obj(result.usage);
  const cacheRead = num(u.cache_read_input_tokens);
  const usage: TurnUsage = {
    inputTokens: num(u.input_tokens) + num(u.cache_creation_input_tokens) + cacheRead,
    cachedInputTokens: cacheRead,
    outputTokens: num(u.output_tokens),
    reasoningTokens: num(obj(u.output_tokens_details).thinking_tokens),
    costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : undefined,
  };
  if (usage.costUsd!==undefined && ![u.input_tokens,u.output_tokens,u.cache_read_input_tokens,u.cache_creation_input_tokens]
      .some(n=>typeof n==="number" && Number.isFinite(n))) usage.tokensUnknown=true;
  return hasAny(usage) ? usage : undefined;
}

export function codexUsage(raw: unknown): TurnUsage | undefined {
  const u = obj(raw);
  const usage: TurnUsage = {
    inputTokens: num(u.input_tokens),
    cachedInputTokens: num(u.cached_input_tokens),
    outputTokens: num(u.output_tokens),
    reasoningTokens: num(u.reasoning_output_tokens),
  };
  return hasAny(usage) ? usage : undefined;
}

export function agyUsage(raw: unknown): TurnUsage | undefined {
  const u = obj(raw);
  const cacheRead = num(u.cache_read_tokens);
  const thinking = num(u.thinking_tokens);
  const usage: TurnUsage = {
    inputTokens: num(u.input_tokens) + cacheRead,
    cachedInputTokens: cacheRead,
    outputTokens: num(u.output_tokens) + thinking,
    reasoningTokens: thinking,
  };
  return hasAny(usage) ? usage : undefined;
}

export function addUsage(a: TurnUsage | undefined, b: TurnUsage | undefined): TurnUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    ...(a.tokensUnknown || b.tokensUnknown ? {tokensUnknown:true} : {}),
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    costUsd: a.costUsd === undefined && b.costUsd === undefined ? undefined : (a.costUsd ?? 0) + (b.costUsd ?? 0),
  };
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

export function formatCost(usd: number): string {
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(usd >= 0.01 ? 3 : 4)}`;
}

/** e.g. "输入 44.0k（缓存 28.5k）· 输出 1.2k（思考 300）· ≈$0.065" */
export function formatUsage(u: TurnUsage): string {
  const parts = [
    `输入 ${formatTokens(u.inputTokens)}${u.cachedInputTokens > 0 ? `（缓存 ${formatTokens(u.cachedInputTokens)}）` : ""}`,
    `输出 ${formatTokens(u.outputTokens)}${u.reasoningTokens > 0 ? `（思考 ${formatTokens(u.reasoningTokens)}）` : ""}`,
  ];
  if (u.tokensUnknown) {
    if (!u.inputTokens && !u.outputTokens) parts.length=0;
    parts.push("Token 用量未知或不完整");
  }
  if (u.costUsd !== undefined) parts.push(`≈${formatCost(u.costUsd)}`);
  return parts.join(" · ");
}
