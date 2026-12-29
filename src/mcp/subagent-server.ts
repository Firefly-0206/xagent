#!/usr/bin/env node
import "../model-discovery.js";
import { saveUsage } from "../orchestrator/usage-history.js";
import { AGENTS, accountFailure, claudeModel } from "../agents.js";
import { acquireProjectLock } from "../project-lock.js";
import { realpathSync } from "node:fs";
import { version } from "../version.js";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { ProjectAccess, scopedDirectory } from "../project-access.js";
import { MODEL_CATALOG, parseEffortLevel, resolveModelInput } from "../models.js";
import { createProviders } from "../providers/index.js";
import { ProjectMemory } from "../orchestrator/project-memory.js";
import {
  AGENT_META,
  type AgentId,
  type EffortLevel,
  type PermissionMode,
  type ProviderAdapter,
  type RunTurnResult,
} from "../types.js";

export interface SubagentServerContext {
  access?: ProjectAccess;
  cwd: string;
  parentMode: PermissionMode;
  depth: number;
  enabledAgents?: AgentId[];
  disableAgyClaude?: boolean;
  usageHistory?: boolean;
  providers: Record<AgentId, ProviderAdapter>;
}

function checkResult(mode: PermissionMode, res: RunTurnResult): RunTurnResult {
  if (mode !== "write" || !res.ok || !res.permissionDenials?.length) return res;
  return { ...res, ok: false, error: "写入任务存在被拒绝的操作，请核查实际改动。\n" + res.text };
}

function formatSubagentReport(
  roleLabel: string | undefined,
  res: RunTurnResult
): string {
  const header = [
    `### 子代理结果: ${AGENT_META[res.agent].name}${res.modelUsed ? ` (${res.modelUsed})` : ""}${
      roleLabel ? ` — 角色: ${roleLabel}` : ""
    }`,
    `- 状态: ${res.ok ? "成功" : "失败"} (${(res.durationMs / 1000).toFixed(1)}s)`,
  ];

  if (res.toolCalls.length > 0) {
    header.push(
      `- 执行的工具 (${res.toolCalls.length}): ${res.toolCalls
        .slice(0, 8)
        .map((t) => `${t.toolName}${t.summary ? `(${t.summary})` : ""}`)
        .join(", ")}`
    );
  }

  const body = res.ok ? res.text.trim() : `错误: ${res.error ?? "未知错误"}`;
  return `${header.join("\n")}\n\n${body}`;
}

// A single MCP client can send requests concurrently, including mixed batch/single calls.
const writeQueues = new Map<string, Promise<void>>();

export function createSubagentMcpServer(ctx: SubagentServerContext): McpServer {
  const memory = new ProjectMemory(ctx.cwd);
  const paused = new Set<AgentId>();
  const allowed = () => (ctx.enabledAgents ?? AGENTS).filter(id => !paused.has(id));
  const check = (id: AgentId, model?: string) => {
    if (!allowed().includes(id)) throw Error(id + " 已禁用或账号不可用");
    if (id === "agy" && ctx.disableAgyClaude && claudeModel(model)) throw Error("AGY 内置 Claude 已禁用");
  };
  const guarded = async (id: AgentId, opts: Parameters<ProviderAdapter["runTurn"]>[0]) => {
    check(id, opts.modelOverride);
    const result = checkResult(opts.mode, await ctx.providers[id].runTurn(opts));
    if (ctx.usageHistory !== false) {
      try { saveUsage(ctx.cwd, result); } catch { /* A logging error must never cause a write retry. */ }
    }
    if (!result.ok && accountFailure(result.error)) paused.add(id);
    return result;
  };
  const root = realpathSync.native(ctx.cwd);
  const dispatch = async (mode: PermissionMode, signal: AbortSignal, run: () => Promise<RunTurnResult>) => {
    if (mode !== "write") return run();
    const prior = writeQueues.get(root) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    writeQueues.set(root, gate);
    try {
      await prior;
      signal.throwIfAborted();
      cap(mode);
      const unlock = ctx.access && acquireProjectLock(ctx.access.lockDir, "subagent.lock");
      try { return await run(); }
      finally { unlock?.(); }
    } finally {
      release();
      if (writeQueues.get(root) === gate) writeQueues.delete(root);
    }
  };
  const scope = (item: { cwd?: string; addDirs?: string[] }) => ({
    cwd: scopedDirectory(ctx.cwd, item.cwd),
    addDirs: item.addDirs?.map(dir => scopedDirectory(ctx.cwd, dir)),
  });
  const cap = (mode: PermissionMode) => {
    if (ctx.access && !ctx.access.trusted) throw new Error("项目未信任或授权已撤销。");
    return ctx.parentMode === "write" ? mode : "readonly";
  };
  // A tool caller may supply an arbitrary working directory. Never look up another project's notes.
  const contextFor = (task: string, cwd?: string) => {
    if (scopedDirectory(root, cwd) !== root) return undefined;
    try { return memory.context(task) || undefined; }
    catch { return undefined; }
  };
  const server = new McpServer({
    name: "xagent_subagents",
    version,
  });

  server.registerTool(
    "list_available_subagents",
    {
      title: "List Available Cross-Model Subagents",
      description:
        "列出当前机器上已就绪可调用的跨厂商官方 CLI 子代理（Claude Code、OpenAI Codex、Google Antigravity）及其可选模型列表。",
      inputSchema: {},
    },
    async () => {
      cap("readonly");
      const ids = allowed();
      const healthMap = Object.fromEntries(await Promise.all(ids.map(async id =>
        [id, await ctx.providers[id].checkHealth()] as const)));
      const lines: string[] = [
        `当前工作区: ${ctx.cwd}`,
        `父会话最高权限: ${ctx.parentMode} (当父会话为 readonly 时，所有子代理强制只读)`,
        "",
      ];

      for (const id of ids) {
        const h = healthMap[id];
        const models = MODEL_CATALOG[id]
          .filter((p) => p.id !== "default" && !(id === "agy" && ctx.disableAgyClaude && claudeModel(p.id)))
          .map((p) => `${p.id} (${p.label})`)
          .join(", ");
        lines.push(
          `- **${id}** (${AGENT_META[id].name}): ${h.available ? "✔ 可用" : "✖ 未就绪"} — ${h.readyMessage}`
        );
        lines.push(`  常用模型: ${models}`);
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }
  );

  server.registerTool(
    "delegate_to_subagent",
    {
      title: "Delegate Task to Another AI Model Subagent",
      description:
        "将子任务委派给指定的官方客户端与具体模型作为子代理执行（如委派给 claude 的 opus-5.5/fable、codex 的 gpt-6-astra/gpt-6.1-sol、或 agy 的 gemini-4-carbon/gemini-4-neon）。子代理在独立干净会话中运行，请在 task 中写明完整上下文与期望输出。",
      inputSchema: {
        agent: z
          .enum(["claude", "codex", "agy"])
          .describe("目标子代理客户端: claude | codex | agy"),
        task: z
          .string()
          .refine(text => text.trim().length > 0, "任务不能为空")
          .describe("给子代理的完整任务说明、相关文件路径与输出格式要求"),
        model: z
          .string()
          .optional()
          .describe(
            "可选具体模型名或简称，例如 gpt-6.2-sol, 6.2Sol, gpt-6.2-astra, opus-5.5, fable, gemini-4-carbon, neon"
          ),
        effort: z
          .enum(["low", "medium", "high", "xhigh", "max"])
          .optional()
          .describe("可选推理思考深度: low | medium | high | xhigh | max"),
        mode: z
          .enum(["readonly", "write"])
          .optional()
          .describe("子代理权限模式，默认 readonly（只读分析/审查）；需要子代理直接创建或修改文件时传 write"),
        cwd: z
          .string()
          .optional()
          .describe("仅允许当前项目内已有的目录"),
        addDirs: z
          .array(z.string())
          .optional()
          .describe("仅允许当前项目内已有的额外目录"),
        role: z
          .string()
          .optional()
          .describe("可选角色头衔，如 Security Auditor / Python Developer"),
      },
    },
    async (args, { signal }) => {
      if (ctx.depth >= 1) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "已阻止嵌套子代理递归调用（当前深度 >= 1），请直接完成当前子任务。",
            },
          ],
        };
      }

      const requestedMode: PermissionMode = args.mode ?? "readonly";
      const effectiveMode = cap(requestedMode);

      const modelOverride = args.model
        ? resolveModelInput(args.model, args.agent).modelId
        : undefined;
      const effortParsed = args.effort ? parseEffortLevel(args.effort) : undefined;
      const effortOverride: EffortLevel | undefined =
        effortParsed && effortParsed !== "default" ? effortParsed : undefined;

      const rolePrefix = args.role ? `你的角色定位: ${args.role}\n\n` : "";

      signal.throwIfAborted();
      const res = await dispatch(effectiveMode, signal, () => guarded(args.agent, {
        signal,
        systemContext: contextFor(args.task, args.cwd),
        prompt: `${rolePrefix}${args.task}`,
        ...scope(args),
        mode: effectiveMode,
        freshSession: true,
        allowSubagents: false,
        modelOverride,
        effortOverride,
      }));

      return {
        isError: !res.ok,
        content: [
          {
            type: "text",
            text: formatSubagentReport(args.role, res),
          },
        ],
      };
    }
  );

  server.registerTool(
    "parallel_subagents",
    {
      title: "Run Multiple Heterogeneous Model Subagents in Parallel",
      description:
        "并行启动 1~4 个不同模型子代理同时执行独立分析、审查或检索（例如同时让 Codex 查并发边界 + 让 Gemini 4 Carbon 评估架构方案），并在全部完成后汇总返回。",
      inputSchema: {
        subtasks: z
          .array(
            z.object({
              agent: z.enum(["claude", "codex", "agy"]),
              role: z.string().optional(),
              model: z.string().optional(),
              effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
              mode: z.enum(["readonly", "write"]).optional(),
              cwd: z.string().optional(),
              addDirs: z.array(z.string()).optional(),
              task: z.string().refine(text => text.trim().length > 0, "任务不能为空"),
            })
          )
          .min(1)
          .max(4)
          .describe("要并行执行的子代理任务列表（最多 4 个）"),
      },
    },
    async ({ subtasks }, { signal }) => {
      if (ctx.depth >= 1) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "已阻止嵌套子代理递归调用（当前深度 >= 1），请直接完成当前子任务。",
            },
          ],
        };
      }

      for (const item of subtasks) check(item.agent, item.model ? resolveModelInput(item.model, item.agent).modelId : undefined);
      let failed = false;
      const executeItem = async (item: (typeof subtasks)[number], forceReadonly: boolean) => {
        const reqMode: PermissionMode = forceReadonly
          ? "readonly"
          : item.mode ?? "readonly";
        const effectiveMode = cap(reqMode);
        const modelOverride = item.model
          ? resolveModelInput(item.model, item.agent).modelId
          : undefined;
        const effortParsed = item.effort ? parseEffortLevel(item.effort) : undefined;
        const effortOverride: EffortLevel | undefined =
          effortParsed && effortParsed !== "default" ? effortParsed : undefined;
        const rolePrefix = item.role ? `你的角色定位: ${item.role}\n\n` : "";

        signal.throwIfAborted();
        const res = await dispatch(effectiveMode, signal, () => guarded(item.agent, {
          signal,
          systemContext: contextFor(item.task, item.cwd),
          prompt: `${rolePrefix}${item.task}`,
          ...scope(item),
          mode: effectiveMode,
          freshSession: true,
          allowSubagents: false,
          modelOverride,
          effortOverride,
        }));
        if (!res.ok) failed = true;

        return formatSubagentReport(item.role, res);
      };

      // Read-only subtasks run concurrently; if multiple write subtasks are requested, serialize writes safely
      subtasks.forEach(scope);
      const writeCount = subtasks.filter((s) => s.mode === "write").length;
      const settled = async (item: (typeof subtasks)[number]) => {
        try { return await executeItem(item, false); }
        catch (err) {
          failed = true;
          return item.agent + " · 执行失败：" + (err instanceof Error ? err.message : String(err));
        }
      };
      let reports: string[];

      if (writeCount <= 1 || ctx.parentMode === "readonly") {
        reports = await Promise.all(subtasks.map(settled));
      } else {
        reports = [];
        for (const s of subtasks) {
          reports.push(await settled(s));
        }
      }

      return {
        isError: failed,
        content: [
          {
            type: "text",
            text: reports.join("\n\n---\n\n"),
          },
        ],
      };
    }
  );

  return server;
}

export async function startStdioSubagentServer(): Promise<void> {
  if (process.env.XAGENT_SUBAGENTS_DISABLED === "1") throw new Error("本轮未授权使用子代理。");
  const agy = process.env.XAGENT_PARENT_AGENT === "agy";
  const cwd = agy ? process.env.XAGENT_AGY_PROJECT : process.env.XAGENT_WORK_CWD || process.cwd();
  if (!cwd) throw new Error("当前 AGY 进程未提供项目目录，已拒绝启动子代理。");
  const access = new ProjectAccess(cwd);
  if (!access.trusted) throw new Error("项目未信任，未启动子代理。请先执行 xagent trust allow。");
  const parentMode: PermissionMode = process.env.XAGENT_PARENT_MODE === "write" ? "write" : "readonly";
  const depth = Number(process.env.XAGENT_SUBAGENT_DEPTH || "0");

  // Force child adapters spawned by this MCP server to run at depth + 1 (no nested subagent recursion)
  process.env.XAGENT_SUBAGENT_DEPTH = String(depth + 1);

  const config = loadConfig(cwd, access.trusted);
  const inherited = process.env.XAGENT_ALLOWED_AGENTS?.split(",");
  if (inherited) config.enabledAgents = (config.enabledAgents ?? AGENTS).filter(id => inherited.includes(id));
  if (!config.enableSubagents) throw new Error("当前配置已关闭子代理。");
  const providers = createProviders(config);
  const server = createSubagentMcpServer({
    access,
    cwd,
    parentMode,
    depth,
    providers, usageHistory: config.usageHistory, enabledAgents: config.enabledAgents, disableAgyClaude: config.disableAgyClaude,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Closing the SDK transport aborts all outstanding tool request signals.
  const close = () => { void server.close(); };
  process.stdin.once("end", close);
  process.once("SIGHUP", close);
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
}

const isDirectEntry = (() => {
  try {
    if (!process.argv[1]) return false;
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return process.argv[1]?.includes("subagent-server") ?? false;
  }
})();

if (isDirectEntry) {
  startStdioSubagentServer().catch((err) => {
    process.stderr.write(
      `[xagent_subagents MCP error] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
