import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentId, EffortLevel } from "./types.js";

export interface ModelPreset {
  id: string; // "default" means let official CLI/SDK use its own configured default
  label: string;
  agent: AgentId;
  aliases: string[];
  source?: "Codex" | "AGY";
  levels?: EffortLevel[];
  description: string;
}

export const EFFORT_LEVELS: Array<{
  id: EffortLevel | "default";
  label: string;
  desc: string;
}> = [
  { id: "default", label: "Default", desc: "跟随客户端默认推理强度" },
  { id: "low", label: "Low", desc: "极速响应，适合简单问答与小改动" },
  { id: "medium", label: "Medium", desc: "均衡思考深度与速度（推荐日常使用）" },
  { id: "high", label: "High", desc: "深度推理，适合复杂重构与疑难排查" },
  { id: "xhigh", label: "XHigh", desc: "超强深度思考，适合核心架构设计" },
  { id: "max", label: "Max", desc: "最大推理算力" },
];

const STATIC_MODEL_CATALOG: Record<AgentId, ModelPreset[]> = {
  claude: [
    {
      id: "default",
      label: "CLI Default",
      agent: "claude",
      aliases: [],
      description: "跟随本机 claude 默认配置",
    },
    {
      id: "claude-opus-5-6", label: "Claude Opus 5.6", agent: "claude",
      aliases: ["opus", "opus-5.6", "opus5.6", "opus-5-6"], description: "复杂工程与长任务",
    },
    {
      id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", agent: "claude",
      aliases: ["sonnet-5.6", "sonnet5.6", "sonnet-5-6"], description: "通用编码模型",
    },
    {
      id: "claude-haiku-5-5", label: "Claude Haiku 5.5", agent: "claude",
      aliases: ["haiku-5.5", "haiku5.5", "haiku-5-5"], description: "轻量低延迟任务",
    },
    {
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      agent: "claude",
      aliases: ["opus-5.5", "opus5.5", "opus-5-5"],
      description: "Opus 5.5，擅长深度推理与复杂工程编码",
    },
    {
      id: "claude-fable-5-2",
      label: "Claude Fable 5.2",
      agent: "claude",
      aliases: ["fable", "fable-5.2", "fable5.2", "fable-5-2"],
      description: "旗舰级 Fable 5.2，面向重型架构与超长多文件任务",
    },
    {
      id: "claude-fable-5-1",
      label: "Claude Fable 5.1",
      agent: "claude",
      aliases: ["fable-5.1", "fable5.1", "fable-5-1"],
      description: "Fable 5.1 稳定前沿推理模型",
    },
    {
      id: "claude-opus-5",
      label: "Claude Opus 5",
      agent: "claude",
      aliases: ["opus-5", "opus5"],
      description: "Claude Opus 5 编码与分析模型",
    },
    {
      id: "sonnet",
      label: "Claude Sonnet (Latest)",
      agent: "claude",
      aliases: ["claude-sonnet", "sonnet-5.5", "claude-sonnet-5-5"],
      description: "高响应速度与高性价比主力编码模型",
    },
    {
      id: "haiku",
      label: "Claude Haiku (Latest)",
      agent: "claude",
      aliases: ["claude-haiku"],
      description: "轻量极速检索与简单修改模型",
    },
  ],
  codex: [
    {
      id: "default",
      label: "CLI Default",
      agent: "codex",
      aliases: [],
      description: "跟随 ~/.codex/config.toml 默认模型",
    },
    {
      id: "gpt-6.3-astra", label: "GPT-6.3 Astra", agent: "codex",
      aliases: ["6.3astra", "6.3-astra", "gpt-6.3"], description: "GPT-6.3 Astra",
    },
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      agent: "codex",
      aliases: ["6.2-sol", "6.2sol", "sol", "gpt6.2-sol", "gpt-6.2"],
      description: "Codex 主力高速编码与日常工程模型",
    },
    {
      id: "gpt-6.2-astra",
      label: "GPT-6.2-Astra",
      agent: "codex",
      aliases: ["6.2-astra", "6.2astra", "astra", "gpt6.2-astra"],
      description: "OpenAI 旗舰重型推理与复杂架构模型",
    },
    {
      id: "gpt-6.1-terra",
      label: "GPT-6.1 Terra",
      agent: "codex",
      aliases: ["6.1-terra", "6.1terra", "terra", "gpt6.1-terra"],
      description: "GPT-6.1 Terra 均衡工程与推理模型",
    },
    {
      id: "gpt-6.1-sol",
      label: "GPT-6.1-Sol",
      agent: "codex",
      aliases: ["6.1-sol", "6.1sol", "gpt6.1-sol"],
      description: "GPT-6.1 Sol 稳定编码与复杂推理模型",
    },
    {
      id: "gpt-6-astra",
      label: "GPT-6-Astra",
      agent: "codex",
      aliases: ["6-astra", "gpt6-astra"],
      description: "GPT-6 Astra 深度系统架构模型",
    },
    {
      id: "gpt-6-luna",
      label: "GPT-6-Luna",
      agent: "codex",
      aliases: ["6-luna", "luna", "gpt6-luna"],
      description: "轻量极速高频任务模型",
    },
  ],
  agy: [
    {
      id: "default",
      label: "CLI Default",
      agent: "agy",
      aliases: [],
      description: "跟随 Antigravity CLI 默认模型",
    },
    {
      id: "gemini-helium", label: "Gemini Helium", agent: "agy",
      aliases: ["helium", "geminihelium"], levels: ["low", "medium", "high", "xhigh"],
      description: "Gemini Helium · 快速编码",
    },
    {
      id: "gemini-4-carbon",
      label: "Gemini 4 Carbon",
      agent: "agy",
      aliases: [
        "carbon",
        "gemini-carbon",
        "g4-carbon",
        "gemini4-carbon",
        "gemini-4-carbon-high",
        "gemini-4-carbon-medium",
        "gemini-4-carbon-low",
      ],
      description: "Gemini 4 旗舰推理模型（自动结合 Effort 映射 low/medium/high）",
    },
    {
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      agent: "agy",
      aliases: [
        "neon",
        "gemini-neon",
        "g4-neon",
        "gemini4-neon",
        "gemini-4-neon-xhigh",
        "gemini-4-neon-high",
        "gemini-4-neon-medium",
        "gemini-4-neon-low",
      ],
      description: "兼顾深度推理与极速多步执行的软件工程主力模型",
    },
    {
      id: "gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      agent: "agy",
      aliases: [
        "hydrogen",
        "gemini-hydrogen",
        "g4-hydrogen",
        "gemini4-hydrogen",
      ],
      description: "轻量极速日常编码与高频工具执行模型",
    },
    {
      id: "gemini-pro-orchestrator",
      label: "Orchestrator (Carbon)",
      agent: "agy",
      aliases: ["orchestrator", "orchestrator-carbon", "agy-orchestrator"],
      description: "官方动态双模型编排（Carbon 顶配规划器 + 高速执行器）",
    },
    {
      id: "gemini-pro-orchestrator-neon",
      label: "Orchestrator (Neon)",
      agent: "agy",
      aliases: ["orchestrator-neon"],
      description: "官方动态双模型编排（Neon 规划器 + 高速执行器）",
    },
    {
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5 (via AGY)",
      agent: "agy",
      aliases: ["agy-opus-5.5", "claude-opus-5-5-medium", "claude-opus-5-5-low"],
      description: "通过 Antigravity 订阅额度调用的内置 Claude Opus 5.5",
    },
    {
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5 (via AGY)",
      agent: "agy",
      aliases: ["agy-sonnet-5.5", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-low"],
      description: "通过 Antigravity 订阅额度调用的内置 Claude Sonnet 5.5",
    },
  ],
};

export function codexPresets(cachePath = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json")): ModelPreset[] {
  const existing = STATIC_MODEL_CATALOG.codex.map(p => ({ ...p }));
  if (!existsSync(cachePath)) return existing;
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as {
      models?: Array<{
        slug?: string;
        supported_reasoning_levels?: {effort: string}[];
        display_name?: string;
        description?: string;
        visibility?: string;
      }>;
    };
    if (!Array.isArray(raw.models)) return existing;
    const knownIds = new Set(existing.map((p) => p.id.toLowerCase()));
    const extras: ModelPreset[] = [];
    for (const m of raw.models) {
      if (!m.slug || !/^[\w.-]{1,100}$/.test(m.slug) || m.visibility === "hide") continue;
      const levels = m.supported_reasoning_levels?.map(x => x.effort)
        .filter((v): v is EffortLevel => v !== "default" && EFFORT_LEVELS.some(l => l.id === v));
      const match = existing.find(p => p.id === m.slug);
      if (match) { match.source = "Codex"; match.levels = levels; }
      if (knownIds.has(m.slug.toLowerCase())) continue;
      knownIds.add(m.slug.toLowerCase());
      extras.push({
        id: m.slug, levels, source: "Codex",
        label: m.display_name?.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 64) || m.slug,
        agent: "codex",
        aliases: [m.slug.replace(/^gpt-/i, ""), m.slug.replace(/[^a-z0-9]/gi, "").toLowerCase()],
        description: (m.description || "本地 Codex 订阅可用模型").replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 60),
      });
    }
    return [...existing, ...extras];
  } catch {
    return existing;
  }
}

export const MODEL_CATALOG: Record<AgentId, ModelPreset[]> = {
  claude: STATIC_MODEL_CATALOG.claude,
  codex: codexPresets(),
  agy: STATIC_MODEL_CATALOG.agy,
};

/**
 * Maps a base Antigravity model family (e.g. "gemini-4-carbon") + effort level
 * to the exact model identifier expected by `agy.exe` (e.g. "gemini-4-carbon-medium").
 */
export function resolveAgyCliModelFlag(
  model?: string,
  effort?: EffortLevel
): { modelArg?: string; effortArg?: string } {
  if (!model) {
    if (!effort) return {};
    return { effortArg: effort };
  }

  const lower = model.trim().toLowerCase();

  if (lower === "orchestrator") {
    return { modelArg: "gemini-pro-orchestrator" };
  }

  // Already has an explicit tier suffix or is an orchestrator slug
  if (
    /-(low|medium|high|xhigh)$/i.test(lower) ||
    lower.startsWith("gemini-pro-orchestrator")
  ) {
    return { modelArg: lower };
  }

  const levels = MODEL_CATALOG.agy.find(p => p.id === lower)?.levels;
  if (levels?.length) {
    if (lower==="gemini-4-carbon" && !effort && levels.includes("medium")) return {modelArg:lower+"-medium"};
    const level = effort === "max" && levels.includes("xhigh") ? "xhigh" : effort && levels.includes(effort) ? effort : levels.includes("high") ? "high" : levels[0];
    return { modelArg: lower + "-" + level };
  }
  if (lower === "gemini-4-carbon") {
    // Carbon supports low, medium, high (map xhigh/max -> high)
    const tier =
      effort === "low"
        ? "low"
        : effort === "high" || effort === "xhigh" || effort === "max"
        ? "high"
        : "medium";
    return { modelArg: `gemini-4-carbon-${tier}` };
  }

  if (lower === "gemini-helium" || lower === "gemini-4-neon" || lower === "gemini-4-hydrogen") {
    // Neon & Hydrogen support low, medium, high, xhigh (map max -> xhigh)
    const tier =
      effort === "max"
        ? "xhigh"
        : effort ?? "high";
    return { modelArg: `${lower}-${tier}` };
  }

  if (lower === "claude-opus-5-5" || lower === "claude-sonnet-5-5") {
    const tier =
      effort === "low"
        ? "low"
        : effort === "medium"
        ? "medium"
        : "high";
    return { modelArg: `${lower}-${tier}` };
  }

  return { modelArg: model, effortArg: effort };
}

/**
 * Resolves user-typed model shorthand (e.g. "6.2Sol", "opus-5.5", "carbon", "Gemini 4 Carbon")
 * to its canonical `{ agent, modelId }`, or passes through any custom model ID.
 */
export function resolveModelInput(
  rawInput: string,
  explicitAgent?: AgentId
): { agent?: AgentId; modelId: string | undefined; displayLabel: string } {
  const cleaned = rawInput.trim();
  const norm = cleaned.toLowerCase().replace(/\s+/g, "-");
  const compactNorm = norm.replace(/[^a-z0-9.]/g, "");

  if (norm === "default" || norm === "auto" || norm === "reset" || norm === "clear") {
    return {
      agent: explicitAgent,
      modelId: undefined,
      displayLabel: "Default",
    };
  }

  // Prefer exact catalog IDs over a different client's shorthand.
  for (const agent of explicitAgent ? [explicitAgent] : (["claude", "codex", "agy"] as AgentId[])) {
    const exact = MODEL_CATALOG[agent].find(p => p.id.toLowerCase() === norm);
    if (exact) return { agent, modelId: exact.id, displayLabel: exact.label };
  }
  if ((!explicitAgent || explicitAgent === "agy") &&
      MODEL_CATALOG.agy.some(p => p.levels?.some(level => p.id + "-" + level === norm))) {
    return { agent: "agy", modelId: norm, displayLabel: norm };
  }

  // If user passed an exact tiered agy ID like "gemini-4-carbon-high", keep it exact for agy!
  if (
    (!explicitAgent || explicitAgent === "agy") &&
    /^((?:gemini-helium|gemini-4-(carbon|neon|hydrogen))-(low|medium|high|xhigh)|claude-(opus|sonnet)-5-5-(low|medium|high))$/i.test(
      norm
    )
  ) {
    return {
      agent: "agy",
      modelId: norm,
      displayLabel: norm,
    };
  }

  const agentsToSearch: AgentId[] = explicitAgent
    ? [explicitAgent]
    : ["claude", "codex", "agy"];

  for (const agent of agentsToSearch) {
    for (const preset of MODEL_CATALOG[agent]) {
      if (preset.id === "default") continue;
      const presetIdLower = preset.id.toLowerCase();
      const presetCompact = presetIdLower.replace(/[^a-z0-9.]/g, "");
      const presetLabelNorm = preset.label.toLowerCase().replace(/\s+/g, "-");
      if (
        norm === presetIdLower ||
        norm === presetLabelNorm ||
        compactNorm === presetCompact ||
        preset.aliases.some((a) => {
          const al = a.toLowerCase();
          return al === norm || al.replace(/[^a-z0-9.]/g, "") === compactNorm;
        })
      ) {
        return {
          agent,
          modelId: preset.id,
          displayLabel: preset.label,
        };
      }
    }
  }

  let inferredAgent = explicitAgent;
  if (!inferredAgent) {
    if (/^(claude|opus|sonnet|haiku|fable)/i.test(norm)) {
      inferredAgent = "claude";
    } else if (/^(gpt|o\d|codex|astra|sol|luna|terra|\d+\.\d+)/i.test(norm)) {
      inferredAgent = "codex";
    } else if (/^(gemini|helium|carbon|neon|hydrogen|argon|orchestrator|gemma)/i.test(norm)) {
      inferredAgent = "agy";
    }
  }

  return {
    agent: inferredAgent,
    modelId: cleaned,
    displayLabel: cleaned,
  };
}

export function formatModelBadge(agent: AgentId, modelId?: string, effort?: EffortLevel): string {
  let label = "Default";
  if (modelId) {
    const preset = MODEL_CATALOG[agent].find(
      (p) => p.id.toLowerCase() === modelId.toLowerCase()
    );
    label = preset ? preset.label : modelId;
  }
  return effort ? `${label} · ${effort}` : label;
}

export function parseEffortLevel(raw: string): EffortLevel | "default" | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "default" || v === "auto" || v === "reset" || v === "off") return "default";
  if (v === "low" || v === "medium" || v === "high" || v === "xhigh" || v === "max") {
    return v;
  }
  return undefined;
}
