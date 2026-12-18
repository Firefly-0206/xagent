import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgyBinary } from "../config.js";
import type { AgentId, PermissionMode } from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface McpSpawnSpec {
  command: string;
  args: string[];
}

export function resolveSubagentServerLaunch(): McpSpawnSpec {
  const distScript = resolve(__dirname, "../../dist/mcp/subagent-server.js");
  if (existsSync(distScript)) {
    return {
      command: process.execPath,
      args: [distScript],
    };
  }

  const srcScript = resolve(__dirname, "../../src/mcp/subagent-server.ts");
  const tsxCli = resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs");
  return {
    command: process.execPath,
    args: [tsxCli, srcScript],
  };
}

export function buildSubagentSystemHint(selfAgent: AgentId): string {
  const others = (["claude", "codex", "agy"] as AgentId[]).filter((a) => a !== selfAgent);
  return [
    "【跨模型子代理能力 (xagent_subagents MCP)】",
    `你可以通过已挂载的 MCP 工具调用其他官方客户端与模型作为你的子代理（可选目标: ${others.join(", ")}，或同端不同模型）：`,
    "- `delegate_to_subagent`: 委派单个子代理执行代码检索、架构评估、Code Review 或编写代码。",
    "  - `model` 参数支持任意官方模型 ID 或简称（例如 Codex 支持 `gpt-6.2-sol` / `6.2Sol` / `gpt-6.2-astra` / `gpt-6.1-terra` / `gpt-6.1-sol`；Claude 支持 `claude-opus-5-5` / `claude-fable-5-2` / `sonnet`；Antigravity 支持 `gemini-4-carbon` / `gemini-4-neon` / `gemini-4-hydrogen`）。即使某模型未在此示例列出，也请直接将用户指定的模型名传给 `model` 参数！",
    "  - 如果需要子代理创建或修改文件，请务必传 `mode: \"write\"`；若目标路径在当前工作区之外（例如用户桌面 `Desktop`），请同时传入 `addDirs: [\"目标目录绝对路径\"]` 或 `cwd: \"目标目录绝对路径\"`。",
    "- `parallel_subagents`: 同时并行派发 2~4 个子代理协同分析并汇总返回。",
    "注意：子代理不共享你的当前对话记忆，调用时请在 `task` 参数中提供完整清晰的指令与目标路径。",
  ].join("\n");
}

export function buildClaudeMcpConfigJson(params: {
  cwd: string;
  mode: PermissionMode;
}): string {
  const launch = resolveSubagentServerLaunch();
  return JSON.stringify({
    mcpServers: {
      xagent_subagents: {
        command: launch.command,
        args: launch.args,
        env: {
          XAGENT_SUBAGENT_DEPTH: "0",
          XAGENT_PARENT_AGENT: "claude",
          XAGENT_PARENT_MODE: params.mode,
          XAGENT_WORK_CWD: params.cwd,
        },
      },
    },
  });
}

export function buildCodexMcpArgs(params: {
  cwd: string;
  mode: PermissionMode;
}): string[] {
  const launch = resolveSubagentServerLaunch();
  return [
    "-c",
    `mcp_servers.xagent_subagents.command=${JSON.stringify(launch.command)}`,
    "-c",
    `mcp_servers.xagent_subagents.args=${JSON.stringify(launch.args)}`,
    "-c",
    `mcp_servers.xagent_subagents.env.XAGENT_SUBAGENT_DEPTH="0"`,
    "-c",
    `mcp_servers.xagent_subagents.env.XAGENT_PARENT_AGENT="codex"`,
    "-c",
    `mcp_servers.xagent_subagents.env.XAGENT_PARENT_MODE=${JSON.stringify(params.mode)}`,
    "-c",
    `mcp_servers.xagent_subagents.env.XAGENT_WORK_CWD=${JSON.stringify(params.cwd)}`,
  ];
}

let agyCliMcpSyncedKey: string | undefined;

/**
 * Ensures `xagent_subagents` is registered in `agy` CLI via official `agy mcp add`.
 * Note: We intentionally do NOT hardcode XAGENT_SUBAGENT_DEPTH=0 here so that when `agy`
 * is spawned as a child subagent (with XAGENT_SUBAGENT_DEPTH=1 in parent env), it inherits
 * depth=1 and prevents recursive subagent loops.
 */
export function ensureAgyCliMcpRegistered(agyBin: string, cwd: string): boolean {
  const launch = resolveSubagentServerLaunch();
  const cacheKey = `${agyBin}|${launch.command}|${launch.args.join(",")}`;
  if (agyCliMcpSyncedKey === cacheKey) {
    return true;
  }

  try {
    const isBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(agyBin);
    const res = spawnSync(
      agyBin,
      [
        "mcp",
        "add",
        "-e",
        "XAGENT_PARENT_AGENT=agy",
        "-e",
        `XAGENT_WORK_CWD=${cwd}`,
        "xagent_subagents",
        launch.command,
        ...launch.args,
      ],
      {
        cwd,
        encoding: "utf8",
        timeout: 8000,
        shell: isBatch,
        windowsHide: true,
      }
    );
    if (res.status === 0) {
      agyCliMcpSyncedKey = cacheKey;
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function registerMcpInAntigravityGlobalConfig(cwd: string): {
  ok: boolean;
  configPath: string;
  message: string;
} {
  const configPath = join(homedir(), ".gemini", "config", "mcp_config.json");
  const launch = resolveSubagentServerLaunch();

  // 1. Register in `agy` CLI (`agy mcp add`) if installed
  const agyBin = resolveAgyBinary();
  let agyCliRegistered = false;
  if (agyBin) {
    agyCliRegistered = ensureAgyCliMcpRegistered(agyBin, cwd);
  }

  // 2. Also register in `~/.gemini/config/mcp_config.json` for Antigravity Desktop App / IDE
  let root: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      root = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch {
      return {
        ok: agyCliRegistered,
        configPath,
        message: agyCliRegistered
          ? `已成功在 agy CLI 中注册 xagent_subagents；但 ${configPath} JSON 格式异常未修改。`
          : `现有的 ${configPath} JSON 格式损坏，为安全起见未自动覆盖，请手动检查。`,
      };
    }
  }

  const servers =
    root.mcpServers && typeof root.mcpServers === "object"
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};

  servers.xagent_subagents = {
    command: launch.command,
    args: launch.args,
    env: {
      XAGENT_PARENT_AGENT: "agy",
      XAGENT_WORK_CWD: cwd,
    },
  };

  root.mcpServers = servers;

  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(root, null, 2) + "\n", "utf8");
    return {
      ok: true,
      configPath,
      message: `已成功将 xagent_subagents 子代理服务注册到 ${
        agyCliRegistered ? "agy CLI 及 " : ""
      }Antigravity 官方配置 (${configPath})！`,
    };
  } catch (err) {
    return {
      ok: agyCliRegistered,
      configPath,
      message: agyCliRegistered
        ? "已成功在 agy CLI 中注册 xagent_subagents！"
        : `写入 ${configPath} 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
