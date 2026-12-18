import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { AgentId, EffortLevel, PermissionMode } from "./types.js";
import type { TaskKind } from "./orchestrator/scheduler.js";

export interface XAgentConfig {
  defaultAgent: AgentId;
  defaultMode: PermissionMode;
  useWorktreeForTeam: boolean;
  enableSubagents: boolean;
  maxContextHandoffChars: number;
  /** Keep the sessions of one-off runs (council / review / team / subagents) on disk. */
  persistOneOffSessions: boolean;
  /** When agy's model group runs out of quota, switch to the other group (Gemini ↔ Claude/GPT). */
  autoSwitchModelOnQuota: boolean;
  /** /team: rounds of handing verifier findings back to the subtask's agent (0 = report only, max 3). */
  teamFixRounds: number;
  smartScheduling?: boolean;
  teamPreferences?: Partial<Record<TaskKind, AgentId>>;
  binaries: {
    claude?: string;
    codex?: string;
    agy?: string;
    python?: string;
  };
  models: {
    claude?: string;
    codex?: string;
    agy?: string;
  };
  efforts: {
    claude?: EffortLevel;
    codex?: EffortLevel;
    agy?: EffortLevel;
  };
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
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<XAgentConfig>;
      merged = {
        ...merged,
        ...raw,
        teamPreferences: { ...merged.teamPreferences, ...raw.teamPreferences },
        binaries: { ...merged.binaries, ...(raw.binaries ?? {}) },
        models: { ...merged.models, ...(raw.models ?? {}) },
        efforts: { ...merged.efforts, ...(raw.efforts ?? {}) },
      };
    } catch {
      // Ignore malformed optional config file and fall back safely
    }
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
  let existing: Record<string, unknown> = {};
  if (existsSync(globalPath)) {
    try {
      existing = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
    } catch {
      existing = {};
    }
  }

  if (patch.defaultAgent) {
    existing.defaultAgent = patch.defaultAgent;
  }

  if (patch.enableSubagents !== undefined) {
    existing.enableSubagents = patch.enableSubagents;
  }

  if (patch.models) {
    const prevModels =
      existing.models && typeof existing.models === "object"
        ? { ...(existing.models as Record<string, unknown>) }
        : {};
    for (const [k, v] of Object.entries(patch.models)) {
      if (v === undefined) delete prevModels[k];
      else prevModels[k] = v;
    }
    existing.models = prevModels;
  }

  if (patch.efforts) {
    const prevEfforts =
      existing.efforts && typeof existing.efforts === "object"
        ? { ...(existing.efforts as Record<string, unknown>) }
        : {};
    for (const [k, v] of Object.entries(patch.efforts)) {
      if (v === undefined) delete prevEfforts[k];
      else prevEfforts[k] = v;
    }
    existing.efforts = prevEfforts;
  }

  try {
    mkdirSync(dirname(globalPath), { recursive: true });
    writeFileSync(globalPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  } catch {
    // Ignore write failure in read-only environments
  }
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
