#!/usr/bin/env node
import { mergeTeam } from "./orchestrator/merge.js";
import { queueCommand } from "./orchestrator/queue.js";
import { executionId } from "./orchestrator/plans.js";
import { AGENTS, editRoster, selectAgents } from "./agents.js";
import { MODEL_CATALOG } from "./models.js";
import { TeamStore } from "./orchestrator/team-state.js";
import { routeAuto, describeRoute } from "./orchestrator/auto.js";
import { stopChildren } from "./providers/subprocess.js";
import { terminalText } from "./terminal-text.js";
import React from "react";
import { version, checkUpdate } from "./version.js";
import { render } from "ink";
import chalk from "chalk";
import { ConfigError, loadConfig, saveUserPreferences } from "./config.js";
import { registerMcpInAntigravityGlobalConfig } from "./mcp/subagent-config.js";
import { startStdioSubagentServer } from "./mcp/subagent-server.js";
import { parseCli, UsageError } from "./cli-args.js";
import { answerJson, readPrompt } from "./ask-io.js";
import { cleanTeam } from "./orchestrator/team-clean.js";
import { OrchestratorEngine } from "./orchestrator/engine.js";
import { createProviders } from "./providers/index.js";
import { createHeadlessPrinter } from "./headless.js";
import { AGENT_META, type AgentId } from "./types.js";
import { App } from "./ui/App.js";
import { ProjectAccess } from "./project-access.js";
import { migrateLegacy } from "./project-state.js";
import { WorkspaceHistory } from "./orchestrator/workspace-history.js";

function printCliHelp(): void {
  console.log(`
${chalk.bold.cyan(`✦ XAgent CLI v${version}`)} — 多 Agent 协同编程终端 (Claude Code + Codex + Antigravity)

${chalk.bold("用法:")}
  xagent                           启动类 Claude Code 交互式多 Agent 终端 (TUI)
  xagent doctor                    检查本机 CLI / SDK 是否可用
  xagent trust [status|allow|revoke] 查看、信任或撤销当前目录授权
  xagent diff [current|任务ID]      查看最近记录、当前改动或隔离任务分支
  xagent undo [list|--confirm ID]   查看历史、预览或确认撤销最近一轮
  xagent team clean [--confirm ID]  预览或清理已完成任务及已合并分支
  --allow-once                     仅本次允许写入（ask/team/resume/retry/undo）
  xagent update --check            查询 GitHub 正式版，不自动安装
  xagent agents [only|enable|disable|all] [助手...]  查看或调整参与助手
  xagent models [list|refresh]     查看模型或刷新客户端列表
  team / review / council 支持 --agents codex,agy 或 --preset daily
  xagent auto [--preview] [--allow-once] <任务>  自动选择工作流
  xagent ask [options] [prompt]    省略问题时读取管道输入
    --stdin 或 -                   在问题后附加标准输入（UTF-8，最多 1 MiB）
    --json                         输出单个 JSON 对象
  xagent council "<prompt>"        已启用助手并行会诊并输出首席架构师汇总共识
  xagent queue [add 任务 | plan ID | start | pause | resume | retry | skip | list]
  xagent queue budget calls|tokens N · move ID 位置 · remove ID
  xagent quota                     本地额度及队列预算
  xagent fix [--preview | --high | --all | --report 文件.md]
  xagent review [--changed | --staged | --since REF | --last | --task ID | --history]
  xagent review [scope]            启动多模型异构交叉 Code Review
  xagent budget | usage [today|week|month|project]
  --budget eco|balanced|quality --max-calls N --max-tokens N --parallel N --fixes N
  xagent plan [--agents codex,agy] <任务>  只读规划并保存草案
  xagent plan list | show ID | run ID      查看或执行计划
  xagent merge ID [--preview | --confirm 确认码]  交付验收结果
  xagent team --preview "<task>"    本地预览分工和调用次数
  xagent team "<task>"             执行 拆解 -> 协作编码 -> 异构验收 全流程
  xagent scheduler                 查看 /team 调度偏好与同类任务执行记录
  xagent memory [操作]             管理当前项目的长期记忆，查看候选和注入预览
  xagent migrate <memory|tasks>    预览旧版记录的迁移范围，确认后再导入
  xagent tasks [ID]                查看当前项目的团队任务或指定任务详情
  xagent resume [ID]               继续中断或未通过的任务（默认最近一次）
  xagent retry [ID]                重试未通过的任务（默认最近一次）
  xagent mcp-install               将跨模型子代理 MCP 服务一键注册到 Antigravity 配置
  xagent mcp-server                以 Stdio MCP Server 模式运行（供任意 MCP 客户端挂载）

${chalk.bold("选项 (用于 ask):")}
  -a, --agent <claude|codex|agy>   指定执行 Agent (默认读取配置)
  --model <model-id-or-alias>      指定具体模型 (如 opus-5.5, fable, gemini-helium, gpt-6.3-astra)
  --effort <级别>                  low / medium / high / xhigh / max / default
  -m, --mode <readonly|write>      权限模式（未信任项目默认只读）
  --                               将后续参数视为正文
  -h, --help                       显示帮助信息
  -v, --version                    显示版本号
`);
}

async function runHeadlessDoctor(engine: OrchestratorEngine): Promise<number> {
  console.log(chalk.bold.cyan("\n✦ XAgent CLI — 环境自检\n"));
  const health = await engine.checkAllHealth(true);
  let readyCount = 0;

  for (const id of ["claude", "codex", "agy"] as AgentId[]) {
    const h = health[id];
    const meta = AGENT_META[id];
    if (h.available) {
      readyCount += 1;
      console.log(`${chalk.green("✔")} ${chalk.bold(meta.name)} ${chalk.dim(`(${h.backend})`)}`);
      console.log(`  状态: ${chalk.green(h.readyMessage)}`);
      if (h.binaryPath) console.log(`  路径: ${chalk.dim(h.binaryPath)}`);
    } else {
      console.log(`${chalk.yellow("○")} ${chalk.bold(meta.name)} ${chalk.dim(`(${h.backend})`)}`);
      console.log(`  状态: ${chalk.yellow(h.readyMessage)}`);
      if (h.binaryPath) console.log(`  路径: ${chalk.dim(h.binaryPath)}`);
      if (h.setupHint) console.log(`  配置指引: ${chalk.cyan(h.setupHint)}`);
    }
    console.log();
  }

  console.log(
    readyCount > 0
      ? chalk.green(`共检测到 ${readyCount}/${engine.getEnabledAgents().length} 个可用的 Agent。运行 xagent 启动交互终端，登录和额度请在各端确认。`)
      : chalk.yellow("暂未检测到就绪通道，请按上方指引安装并登录任一 CLI。")
  );
  return readyCount > 0 ? 0 : 1;
}

let jsonOutput = false;
let response: string | undefined;
async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  const flag = argv.length === 2 && !argv[0].startsWith("-") ? argv[1] : argv[0];
  if (flag === "-h" || flag === "--help") {
    printCliHelp();
    return;
  }
  if (flag === "-v" || flag === "--version") {
    console.log(version);
    return;
  }
  const end = argv.indexOf("--");
  jsonOutput = argv[0] === "ask" && argv.slice(1, end < 0 ? argv.length : end).includes("--json");
  const parsed = parseCli(argv, !process.stdin.isTTY);
  const { args, once } = parsed;
  const auto = parsed.sub === "auto" ? routeAuto(args.join(" ")) : undefined;
  if (auto) {
    console.log(describeRoute(auto));
    if (parsed.preview) return;
  }
  const sub = auto?.kind ?? parsed.sub;
  const ask = auto?.kind === "ask" ? parseCli(["ask", "--mode", auto.mode, "--", ...args]).ask : parsed.ask;
  if (ask?.stdin) {
    if (process.stdin.isTTY) throw new UsageError("请通过管道或文件重定向提供标准输入。");
    ask.prompt = await readPrompt(ask.prompt, process.stdin);
  }
  if (sub === "update") {
    try {
      console.log(await checkUpdate());
    } catch (error) {
      console.error("检查更新失败", error instanceof Error ? error.message : "请检查网络连接");
      process.exitCode = 1;
    }
    return;
  }

  const cwd = process.cwd();
  const access = new ProjectAccess(cwd);
  if (sub === "migrate") {
    console.log(terminalText(migrateLegacy(access, args[0] as "memory" | "tasks", args[2])));
    return;
  }
  if (sub === "trust") {
    console.log(access.change(args[0] ?? ""));
    return;
  }
  if (sub === "diff" || sub === "undo") {
    const history = new WorkspaceHistory(access);
    if (once) access.change("once");
    if (sub === "undo" && args[0] === "--confirm" && !once && loadConfig(cwd, access.trusted).defaultMode !== "write") {
      throw new Error("只读模式不可撤销。请确认 ID 后加 --allow-once 单独授权撤销。");
    }
    console.log(terminalText(sub === "diff" ? history.diff(args[0]) : args[0] === "list" ? history.list() : history.undo(args[1])));
    return;
  }

  if (sub === "mcp-server") {
    await startStdioSubagentServer();
    return;
  }

  if (sub === "mcp-install") {
    const settings = loadConfig(cwd, access.trusted);
    if (!(settings.enabledAgents ?? AGENTS).includes("agy")) throw Error("AGY 已禁用");
    if (!access.trusted) throw new Error("请先确认项目可信并运行 xagent trust allow。");
    if (settings.defaultMode !== "write") throw new Error("安装子代理需要 WRITE 模式。");
    const res = registerMcpInAntigravityGlobalConfig(cwd, settings.binaries.agy);
    console.log(res.ok ? chalk.green(`✔ ${res.message}`) : chalk.red(`✖ ${res.message}`));
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  if (sub === "agents" && args.length && !(args.length === 1 && args[0] === "list")) {
    const global = loadConfig(cwd, false);
    let enabledAgents: AgentId[];
    try { enabledAgents = editRoster(global.enabledAgents ?? AGENTS, args); }
    catch (e) { throw new UsageError((e as Error).message); }
    const defaultAgent = enabledAgents.includes(global.defaultAgent) ? global.defaultAgent : enabledAgents[0];
    // Validate the proposed intersection before persisting it, including recovery from an empty one.
    loadConfig(cwd, access.trusted, enabledAgents);
    saveUserPreferences({ enabledAgents, defaultAgent });
  }
  const config = loadConfig(cwd, access.trusted);
  config.budget = { ...config.budget, ...parsed.budget };
  if (sub === "merge") {
    console.log(terminalText(mergeTeam(access,args,config.defaultMode === "write")));
    return;
  }
  if (sub === "team-clean") {
    if (once) access.change("once");
    console.log(terminalText(cleanTeam(access, once || config.defaultMode === "write", args[2])));
    return;
  }
  if (once) {
    access.change("once");
    config.defaultMode = "write";
    config.enableSubagents = false;
  }
  if (auto?.mode === "write" && config.defaultMode !== "write") throw new Error("当前只读，确认后可使用 --allow-once。");
  if (!parsed.preview && !access.canWrite && (ask?.mode === "write" || ["team", "resume", "retry"].includes(sub))) {
    throw new Error("项目未授权写入，请使用 --allow-once，或确认可信后运行 xagent trust allow。");
  }
  if (sub === "models" && (args.length > 1 || (args.length && !["list", "refresh"].includes(args[0])))) {
    throw new UsageError("用法：xagent models [list|refresh]");
  }
  if (["team", "review", "council"].includes(sub)) selectAgents(config.enabledAgents ?? AGENTS, config, parsed.selection);
  const providers = createProviders(config);
  const engine = new OrchestratorEngine({ cwd, config, providers, access });
  if (sub === "team" && parsed.preview) {
    console.log(terminalText(engine.withAgents(parsed.selection, () => engine.previewTeam(args.join(" ")))));
    return;
  }
  if (sub === "usage" || sub === "budget") {
    console.log(terminalText(sub === "usage" ? engine.history(args[0] ?? "today") : engine.budget.command()));
    return;
  }
  if (sub === "agents") {
    console.log(terminalText(engine.agentReport()));
    return;
  }
  if (sub === "models") {
    if (args[0] === "refresh") console.log(terminalText(await engine.refreshModels()));
    for (const id of engine.getEnabledAgents()) {
      for (const m of MODEL_CATALOG[id].filter(m => engine.allowsModel(id, m.id))) {
        console.log(terminalText([id, m.id, m.source ?? "预设", m.levels?.join("/")].filter(Boolean).join("  ")));
      }
    }
    return;
  }
  if (sub === "doctor" || (!sub && !process.stdin.isTTY)) {
    try {
      process.exitCode = await runHeadlessDoctor(engine);
    } finally {
      await engine.resetAllSessions();
    }
    return;
  }

  if (sub === "scheduler") {
    console.log(terminalText(engine.schedulerReport()));
    return;
  }

  if (sub === "memory") {
    const result = engine.memory.command(args.join(" "));
    if (result.ok) console.log(terminalText(result.text));
    else {
      console.error(terminalText(result.text));
      process.exitCode = result.text.startsWith("用法") ? 2 : 1;
    }
    return;
  }

  if (sub === "tasks") {
    console.log(terminalText(new TeamStore(cwd).describe(args[0], true)));
    return;
  }

  if (sub) {
    const task = args.join(" ").trim();
    const printer = createHeadlessPrinter();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    process.once("SIGHUP", cancel);
    try {
      let passed: boolean;
      if (ask) {
        if (ask.mode) engine.setMode(ask.mode);
        const target = ask.agent ?? (auto ? await engine.autoAgent(ask.prompt, controller.signal) : engine.getLeadAgent());
        if (ask.resetModel) engine.setAgentModel(target, undefined);
        if (ask.resetEffort) engine.setAgentEffort(target, undefined);
        const notes: string[] = [];
        const output = ask.json ? { onSystemNote: (note: string) => { notes.push(note); } } : printer;
        const result = await engine.runSingleTurn(target, ask.prompt, output,
          controller.signal, { modelOverride: ask.modelOverride, effortOverride: ask.effortOverride });
        if (ask.json) response = answerJson(result, controller.signal.aborted, notes);
        passed = result.ok;
      } else if (sub === "quota") {
        console.log(terminalText(await engine.quotaReport()));
        passed = true;
      } else if (sub === "queue") {
        const result=await queueCommand(cwd,engine,task,printer,controller.signal);
        console.log(terminalText(result.content));
        passed=result.ok;
      } else if (sub === "fix") {
        const result=await engine.withAgents(parsed.selection,()=>engine.fixCommand(task,printer,controller.signal));
        console.log(terminalText(result.content));
        passed=true;
      } else if (sub === "review" || sub === "council") {
        const results = await engine.withAgents(parsed.selection, () => sub === "review"
          ? engine.runCrossReview(task, printer, controller.signal)
          : engine.runCouncil(task, printer, controller.signal));
        passed = results.length > 0 && results.every(r => r.ok && r.text.trim().length > 0);
        if (!passed && !controller.signal.aborted) {
          console.error(`${sub} 未完整执行，请检查可用的 Agent 和上方输出。`);
        }
      } else if (sub === "plan") {
        const draft = parsed.literalPlan ? undefined : executionId(task);
        if (draft) passed = await engine.withAgents(parsed.selection,
          () => engine.runTeamWorkflow("",printer,controller.signal,undefined,draft));
        else {
          const result = await engine.withAgents(parsed.selection, () => engine.planCommand(task,printer,controller.signal,parsed.literalPlan));
          console.log(terminalText(result.content));
          passed = true;
        }
      } else if (sub === "team") {
        passed = await engine.withAgents(parsed.selection, () => engine.runTeamWorkflow(task, printer, controller.signal));
      } else if (sub === "resume" || sub === "retry") {
        passed = await engine.resumeTeamWorkflow(sub, task, printer, controller.signal);
      } else {
        throw new UsageError(`未知命令 ${sub}`);
      }
      if (!passed) process.exitCode = 1;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
      process.off("SIGHUP", cancel);
      if (controller.signal.aborted) process.exitCode = 130;
      await engine.resetAllSessions();
    }
    return;
  }

  const { waitUntilExit } = render(<App cwd={cwd} engine={engine} access={access} />, { exitOnCtrlC: false });
  try { await waitUntilExit(); } finally { stopChildren(); }
}

await main().catch((error: unknown) => {
  const message = terminalText(error instanceof Error ? error.message : String(error));
  if (jsonOutput) response = JSON.stringify({ ok: false, text: "", error: message });
  else console.error(chalk.red(message));
  if (process.exitCode !== 130) {
    process.exitCode = error instanceof UsageError || error instanceof ConfigError ? 2 : 1;
  }
});
if (response) console.log(response);
