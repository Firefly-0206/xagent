import type { AgentId } from "../types.js";
import { resolveModelInput } from "../models.js";

export type PromptRoute =
  | { kind: "single"; agent: AgentId; modelOverride?: string; prompt: string }
  | { kind: "council"; prompt: string };

export function parsePromptRouting(input: string, defaultAgent: AgentId): PromptRoute {
  const trimmed = input.trim();
  const match = /^@(claude|codex|agy|antigravity|all)(?::([^\s,，]+))?(?=$|[\s,，])[,，]?\s*([\s\S]*)$/i.exec(
    trimmed
  );
  if (!match) {
    return { kind: "single", agent: defaultAgent, prompt: trimmed };
  }

  const tag = match[1].toLowerCase();
  const rawModelTag = match[2]?.trim();
  const rest = match[3].trim();
  const prompt = rest;

  if (tag === "all") {
    return { kind: "council", prompt };
  }

  const agent: AgentId =
    tag === "antigravity" || tag === "agy" ? "agy" : (tag as AgentId);

  const modelOverride = rawModelTag
    ? resolveModelInput(rawModelTag, agent).modelId
    : undefined;

  return { kind: "single", agent, modelOverride, prompt };
}
