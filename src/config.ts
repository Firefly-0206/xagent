import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { kinds } from "./orchestrator/scheduler.js";
import type { AgentId, EffortLevel } from "./types.js";

const agent = z.enum(["claude", "codex", "agy"]);
const nonEmpty = z.string().trim().min(1);
const configSchema = z.object({
  $schema: z.string().optional(),
  defaultAgent: agent,
  defaultMode: z.enum(["readonly", "write"]),
  useWorktreeForTeam: z.boolean(),
  enableSubagents: z.boolean(),
  maxContextHandoffChars: z.number().int().positive().safe(),
  persistOneOffSessions: z.boolean(),
  autoSwitchModelOnQuota: z.boolean(),
  teamFixRounds: z.number().int().min(0).max(3),
  smartScheduling: z.boolean().optional(),
  teamPreferences: z.record(kinds, agent).optional(),
  binaries: z.record(z.enum(["claude", "codex", "agy", "python"]), nonEmpty),
  models: z.record(agent, nonEmpty),
  efforts: z.record(agent, z.enum(["low", "medium", "high", "xhigh", "max"])),
}).strict();

export type XAgentConfig = z.infer<typeof configSchema>;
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
      : issue.code === "invalid_enum_value" ? "可选值 " + issue.options.join(" / ")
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

export function loadConfig(cwd: string): XAgentConfig {
  const globalPath = join(homedir(), ".xagent", "config.json");
  const localPath = resolve(cwd, ".xagent.json");

  let merged: XAgentConfig = structuredClone(DEFAULT_CONFIG);

  for (const filePath of [globalPath, localPath]) {
    const raw = readConfig(filePath);
    merged = {
      ...merged,
      ...raw,
      teamPreferences: { ...merged.teamPreferences, ...raw.teamPreferences },
      binaries: { ...merged.binaries, ...raw.binaries },
      models: { ...merged.models, ...raw.models },
      efforts: { ...merged.efforts, ...raw.efforts },
    };
  }
  return merged;
}

export function saveUserPreferences(patch: {
  defaultAgent?: AgentId;
  enableSubagents?: boolean;
  models?: Partial<Record<AgentId, string | undefined>>;
  efforts?: Partial<Record<AgentId, EffortLevel | undefined>>;
}): void {
  const globalPath = join(homedir(), ".xagent", "config.json");
  const existing = readConfig(globalPath);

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
  writeFileSync(globalPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
}

function whichBinary(names: string[]): string | undefined {
  const isWin = process.platform === "win32";
  const locator = isWin ? "where.exe" : "which";
  for (const name of names) {
    try {
      const res = spawnSync(locator, [name], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout) {
        const firstLine = res.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0);
        if (firstLine) {
          return firstLine;
        }
      }
    } catch {
      // ignore and continue checking fallbacks
    }
  }
  return undefined;
}

export function resolveClaudeBinary(configured?: string): string | undefined {
  if (configured && existsSync(configured)) return configured;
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
  if (configured && existsSync(configured)) return configured;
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
  if (configured && existsSync(configured)) return configured;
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
  if (configured && existsSync(configured)) return configured;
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

/**
 * Detects extra existing directories referenced in a write task (e.g. "桌面" / "Desktop" or explicit paths)
 * so official CLIs (`claude --add-dir`, `codex --add-dir`, `agy --add-dir`) can write there safely.
 */
export function inferExtraWritableDirs(
  prompt: string,
  baseCwd: string,
  explicitDirs?: string[]
): string[] {
  const result = new Set<string>();
  const normalizedBase = resolve(baseCwd).toLowerCase();

  const addCandidate = (dirPath: string) => {
    try {
      const abs = resolve(dirPath);
      if (abs.toLowerCase() === normalizedBase) return;
      if (existsSync(abs)) {
        result.add(abs);
      } else {
        const parent = dirname(abs);
        if (parent && parent.toLowerCase() !== normalizedBase && existsSync(parent)) {
          result.add(parent);
        }
      }
    } catch {
      // ignore invalid path strings
    }
  };

  for (const d of explicitDirs ?? []) {
    if (d && d.trim()) addCandidate(d.trim());
  }

  if (/桌面|\bdesktop\b/i.test(prompt)) {
    const desktopDir = join(homedir(), "Desktop");
    if (existsSync(desktopDir)) {
      addCandidate(desktopDir);
    }
  }

  // Match explicit Windows paths like C:\Users\name\Desktop or C:\Users\name\Desktop\hello.py
  const winMatches = prompt.match(/[A-Za-z]:[\\/][^\s"'`<>|?*，。；！）)]+/g) ?? [];
  for (const m of winMatches) {
    addCandidate(m);
  }

  return Array.from(result);
}
