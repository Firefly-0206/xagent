import { budgetSchema } from "./orchestrator/budget.js";
import { savePrivate } from "./project-access.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import { z } from "zod";
import { kinds } from "./orchestrator/scheduler.js";
import type { AgentId, EffortLevel } from "./types.js";

const agent = z.enum(["claude", "codex", "agy"]);
const rosterSchema = z.array(agent).min(1).max(3).refine(v => new Set(v).size === v.length, "助手不能重复");
const nonEmpty = z.string().trim().min(1);
const configSchema = z.object({
  $schema: z.string().optional(),
  defaultAgent: agent,
  enabledAgents: rosterSchema.optional(),
  teams: z.record(z.string().regex(/^[\w\u4e00-\u9fff-]+$/), rosterSchema).optional(),
  roles: z.object({
    planner: agent.optional(), reviewer: z.union([agent, z.literal("auto")]).optional(),
    backend: agent.optional(), frontend: agent.optional(), tests: agent.optional(), docs: agent.optional(),
    general: agent.optional(), architecture: agent.optional(),
  }).strict().optional(),
  disableAgyClaude: z.boolean().optional(),
  defaultMode: z.enum(["readonly", "write"]),
  useWorktreeForTeam: z.boolean(),
  enableSubagents: z.boolean(),
  maxContextHandoffChars: z.number().int().positive().safe(),
  persistOneOffSessions: z.boolean(),
  autoSwitchModelOnQuota: z.boolean(),
  teamFixRounds: z.number().int().min(0).max(3),
  budget: budgetSchema.optional(),
  autoEffort: z.boolean().optional(),
  autoModel: z.boolean().optional(),
  contextLimits: z.partialRecord(agent, z.number().int().min(256).max(100000)).optional(),
  sessionHistory: z.boolean().optional(),
  usageHistory: z.boolean().optional(),
  smartScheduling: z.boolean().optional(),
  idleTimeoutMs: z.number().int().min(0).max(2147483647).optional(),
  teamPreferences: z.partialRecord(kinds, agent).optional(),
  binaries: z.partialRecord(z.enum(["claude", "codex", "agy", "python"]), nonEmpty),
  models: z.partialRecord(agent, nonEmpty),
  efforts: z.partialRecord(agent, z.enum(["low", "medium", "high", "xhigh", "max"])),
}).strict();

export type XAgentConfig = z.infer<typeof configSchema> & { projectAgents?: AgentId[] };
export class ConfigError extends Error {}

const partialConfig = configSchema.partial();
function readConfig(filePath: string): Partial<XAgentConfig> {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigError(`无法读取配置文件 ${filePath}，请检查路径和权限。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    // Parser exceptions may contain fragments of private configuration.
    throw new ConfigError(`配置文件 ${filePath} 不是有效的 JSON，请检查引号、逗号和括号。`);
  }
  const result = partialConfig.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue.path.join(".") || "根对象";
    const reason = issue.code === "unrecognized_keys" ? "未知字段 " + issue.keys.join(", ")
      : issue.code === "invalid_value" ? "可选值 " + issue.values.join(" / ")
      : issue.code === "invalid_type" ? "需要 " + issue.expected
      : issue.message;
    throw new ConfigError(`配置文件 ${filePath} 的 ${path} 无效（${reason}）。`);
  }
  return result.data;
}

const DEFAULT_CONFIG: XAgentConfig = {
  defaultAgent: "claude",
  defaultMode: "write",
  useWorktreeForTeam: true,
  enableSubagents: true,
  maxContextHandoffChars: 6000,
  persistOneOffSessions: false,
  autoSwitchModelOnQuota: true,
  teamFixRounds: 1,
  smartScheduling: true,
  binaries: {},
  models: {},
  efforts: {},
};

export function loadConfig(cwd: string, trusted = true, proposed?: AgentId[]): XAgentConfig {
  const globalPath = join(homedir(), ".xagent", "config.json");
  const localPath = resolve(cwd, ".xagent.json");

  let merged: XAgentConfig = structuredClone(DEFAULT_CONFIG);

  // Keep workstation selection separate so older clients with strict config parsing still start.
  const personal = readConfig(join(homedir(), ".xagent", "agents.json"));
  for (const filePath of [globalPath, localPath]) {
    const raw = readConfig(filePath);
    if (!trusted && filePath === localPath) continue;
    if (filePath === localPath) merged.projectAgents = raw.enabledAgents;
    if (filePath === globalPath) {
      if (proposed || personal.enabledAgents) raw.enabledAgents = proposed ?? personal.enabledAgents;
      if (personal.disableAgyClaude !== undefined) raw.disableAgyClaude = personal.disableAgyClaude;
    }
    merged = {
      ...merged,
      ...raw,
      enabledAgents: merged.enabledAgents && raw.enabledAgents
        ? merged.enabledAgents.filter(id => raw.enabledAgents!.includes(id)) : raw.enabledAgents ?? merged.enabledAgents,
      disableAgyClaude: merged.disableAgyClaude || raw.disableAgyClaude,
      sessionHistory: merged.sessionHistory === false ? false : raw.sessionHistory ?? merged.sessionHistory,
      usageHistory: merged.usageHistory === false ? false : raw.usageHistory ?? merged.usageHistory,
      budget: { ...merged.budget, ...raw.budget },
      contextLimits: { ...merged.contextLimits, ...raw.contextLimits },
      roles: { ...merged.roles, ...raw.roles },
      teams: { ...merged.teams, ...raw.teams },
      teamPreferences: { ...merged.teamPreferences, ...raw.teamPreferences },
      binaries: { ...merged.binaries, ...raw.binaries },
      models: { ...merged.models, ...raw.models },
      efforts: { ...merged.efforts, ...raw.efforts },
    };
  }
  if (merged.enabledAgents) {
    const first = merged.enabledAgents[0];
    if (!first) throw new ConfigError("全局和项目助手名单没有交集，请调整配置。");
    if (!merged.enabledAgents.includes(merged.defaultAgent)) merged.defaultAgent = first;
  }
  if (!trusted) {
    merged.defaultMode = "readonly";
    merged.enableSubagents = false;
  }
  return merged;
}

export function saveUserPreferences(patch: {
  enabledAgents?: AgentId[];
  disableAgyClaude?: boolean;
  defaultAgent?: AgentId;
  enableSubagents?: boolean;
  models?: Partial<Record<AgentId, string | undefined>>;
  efforts?: Partial<Record<AgentId, EffortLevel | undefined>>;
}): void {
  const globalPath = join(homedir(), ".xagent", "config.json");
  const existing = readConfig(globalPath);

  if (patch.enabledAgents || patch.disableAgyClaude !== undefined) {
    const file = join(dirname(globalPath), "agents.json");
    const current = readConfig(file);
    if (patch.enabledAgents) current.enabledAgents = rosterSchema.parse(patch.enabledAgents);
    if (patch.disableAgyClaude !== undefined) current.disableAgyClaude = patch.disableAgyClaude;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    savePrivate(file, current, true);
  }
  if (patch.defaultAgent) {
    existing.defaultAgent = patch.defaultAgent;
  }

  if (patch.enableSubagents !== undefined) {
    existing.enableSubagents = patch.enableSubagents;
  }

  if (patch.models) {
    const prevModels = { ...existing.models };
    for (const k of Object.keys(patch.models) as AgentId[]) {
      const v = patch.models[k];
      if (v === undefined) delete prevModels[k];
      else prevModels[k] = v;
    }
    existing.models = prevModels;
  }

  if (patch.efforts) {
    const prevEfforts = { ...existing.efforts };
    for (const k of Object.keys(patch.efforts) as AgentId[]) {
      const v = patch.efforts[k];
      if (v === undefined) delete prevEfforts[k];
      else prevEfforts[k] = v;
    }
    existing.efforts = prevEfforts;
  }

  mkdirSync(dirname(globalPath), { recursive: true });
  savePrivate(globalPath, existing, true);
}

function whichBinary(names: string[]): string | undefined {
  // Never search the project itself via implicit or relative PATH entries.
  const dirs = (process.env.PATH ?? "").split(delimiter).map(p => p.replace(/^"|"$/g, "")).filter(isAbsolute);
  for (const name of names) {
    for (const dir of dirs) {
      const path = join(dir, name);
      try {
        if (!statSync(path).isFile()) continue;
        accessSync(path, constants.X_OK);
        return path;
      } catch { /* continue searching PATH */ }
    }
  }
  return undefined;
}

export function resolveClaudeBinary(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const home = homedir();
  const candidates =
    process.platform === "win32"
      ? [
          join(home, ".local", "bin", "claude.exe"),
          join(home, "AppData", "Roaming", "npm", "claude.cmd"),
          join(home, "AppData", "Local", "Programs", "claude", "claude.exe"),
        ]
      : [
          join(home, ".local", "bin", "claude"),
          "/usr/local/bin/claude",
          "/opt/homebrew/bin/claude",
        ];

  const foundInPath = whichBinary(
    process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"]
  );
  if (foundInPath) return foundInPath;

  return candidates.find((p) => existsSync(p));
}

export function resolveCodexBinary(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const home = homedir();
  const candidates =
    process.platform === "win32"
      ? [
          join(home, "AppData", "Local", "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
          join(home, "AppData", "Roaming", "npm", "codex.cmd"),
        ]
      : ["/usr/local/bin/codex", "/opt/homebrew/bin/codex", join(home, ".local", "bin", "codex")];

  const foundInPath = whichBinary(
    process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"]
  );
  if (foundInPath) return foundInPath;

  return candidates.find((p) => existsSync(p));
}

export function resolveAgyBinary(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const home = homedir();
  const candidates =
    process.platform === "win32"
      ? [
          join(home, "AppData", "Local", "agy", "bin", "agy.exe"),
          join(home, "AppData", "Local", "agy", "bin", "agy.cmd"),
          join(home, ".local", "bin", "agy.exe"),
          join(home, ".local", "bin", "agy.cmd"),
          join(home, "AppData", "Local", "Programs", "Antigravity", "bin", "agy.exe"),
          join(home, "AppData", "Local", "antigravity-cli", "bin", "agy.exe"),
          join(home, "AppData", "Roaming", "Antigravity", "bin", "agy.exe"),
          join(home, "AppData", "Roaming", "Antigravity", "bin", "agy.cmd"),
          join(home, ".gemini", "antigravity", "bin", "agy.exe"),
          join(home, ".gemini", "antigravity", "bin", "agy.cmd"),
        ]
      : [
          join(home, ".local", "bin", "agy"),
          join(home, ".gemini", "antigravity", "bin", "agy"),
          "/usr/local/bin/agy",
          "/opt/homebrew/bin/agy",
        ];

  const foundInPath = whichBinary(
    process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]
  );
  if (foundInPath) return foundInPath;

  return candidates.find((p) => existsSync(p));
}

export function resolvePythonBinary(configured?: string): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const foundInPath = whichBinary(
    process.platform === "win32" ? ["python.exe", "python"] : ["python3", "python"]
  );
  if (foundInPath && !foundInPath.includes("WindowsApps")) {
    return foundInPath;
  }
  if (process.platform === "win32") {
    const winFallbacks = [
      "C:\\Python314\\python.exe",
      "C:\\Python313\\python.exe",
      "C:\\Python312\\python.exe",
      "C:\\Python311\\python.exe",
    ];
    const match = winFallbacks.find((p) => existsSync(p));
    if (match) return match;
  }
  return foundInPath;
}

/** Never grant filesystem access based on words or paths in a model prompt. */
export function inferExtraWritableDirs(
  _prompt: string,
  baseCwd: string,
  explicitDirs?: string[]
): string[] {
  return [...new Set((explicitDirs ?? []).filter(d => d.trim()).map(d => resolve(baseCwd, d)))];
}
