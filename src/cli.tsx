#!/usr/bin/env node
import React from "react";
import { version, checkUpdate } from "./version.js";
import { render } from "ink";
import chalk from "chalk";
import { loadConfig } from "./config.js";
import { registerMcpInAntigravityGlobalConfig } from "./mcp/subagent-config.js";
import { startStdioSubagentServer } from "./mcp/subagent-server.js";
import { parseEffortLevel, resolveModelInput } from "./models.js";
import { OrchestratorEngine } from "./orchestrator/engine.js";
import { createProviders } from "./providers/index.js";
import { createHeadlessPrinter } from "./headless.js";
import {
  AGENT_META,
  type AgentId,
  type EffortLevel,
  type PermissionMode,
} from "./types.js";
import { App } from "./ui/App.js";

function printCliHelp(): void {
  console.log(`
${chalk.bold.cyan(`✦ XAgent CLI v${version}`)} — 多 Agent 协同编程终端 (Claude Code + Codex + Antigravity)

${chalk.bold("用法:")}
  xagent                           启动类 Claude Code 交互式多 Agent 终端 (TUI)
  xagent doctor                    检查本机 CLI / SDK 是否可用
  xagent update --check            查询 GitHub 正式版，不自动安装
  xagent ask [options] "<prompt>"  单次非交互调用指定 Agent
  xagent council "<prompt>"        三端并行会诊并输出首席架构师汇总共识
  xagent review [scope]            启动多模型异构交叉 Code Review
  xagent team "<task>"             执行 拆解 -> 协作编码 -> 异构验收 全流程
  xagent scheduler                 查看 /team 调度偏好与同类任务执行记录
  xagent memory [操作]             管理当前项目的长期记忆，查看候选和注入预览
  xagent tasks [ID]                查看当前项目的团队任务或指定任务详情
  xagent resume [ID]               继续中断或未通过的任务（默认最近一次）
  xagent retry [ID]                重试未通过的任务（默认最近一次）
  xagent mcp-install               将跨模型子代理 MCP 服务一键注册到 Antigravity 配置
  xagent mcp-server                以 Stdio MCP Server 模式运行（供任意 MCP 客户端挂载）

${chalk.bold("选项 (用于 ask):")}
  -a, --agent <claude|codex|agy>   指定执行 Agent (默认读取配置或自动选择就绪端)
  --model <model-id-or-alias>      指定具体模型 (如 opus-5.5, fable, gemini-4-carbon, gpt-6-astra)
  --effort <low|medium|high|xhigh> 指定推理强度
  -m, --mode <readonly|write>      权限模式 (默认 write)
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
      ? chalk.green(`共检测到 ${readyCount}/3 个可用的 Agent，可直接运行 npm start 或 xagent 启动交互终端！`)
      : chalk.yellow("暂未检测到就绪通道，请按上方指引安装并登录任一 CLI。")
  );
  return 0;
}


async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes("-h") || argv.includes("--help")) {
    printCliHelp();
    return;
  }

  if (argv.includes("-v") || argv.includes("--version")) {
    console.log(version);
    return;
  }

  const sub = argv[0];
  if (sub === "update") {
    if (argv.length !== 2 || argv[1] !== "--check") {
      console.error("用法：xagent update --check");
      process.exitCode = 2;
      return;
    }
    try {
      console.log(await checkUpdate());
    } catch (error) {
      console.error("检查更新失败", error instanceof Error ? error.message : "请检查网络连接");
      process.exitCode = 1;
    }
    return;
  }

  const cwd = process.cwd();
  const config = loadConfig(cwd);
  const providers = createProviders(config);
  const engine = new OrchestratorEngine({ cwd, config, providers });

  if (sub === "mcp-server") {
    await startStdioSubagentServer();
    return;
  }

  if (sub === "mcp-install") {
    const res = registerMcpInAntigravityGlobalConfig(cwd);
    console.log(res.ok ? chalk.green(`✔ ${res.message}`) : chalk.red(`✖ ${res.message}`));
    process.exit(res.ok ? 0 : 1);
  }

  if (sub === "doctor") {
    const code = await runHeadlessDoctor(engine);
    await engine.resetAllSessions();
    process.exit(code);
  }

  if (sub === "ask") {
    let agent: AgentId = engine.getLeadAgent();
    let explicitAgent = false;
    let mode: PermissionMode = engine.getMode();
    let rawModel: string | undefined;
    let effortOverride: EffortLevel | undefined;
    const promptParts: string[] = [];

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if ((arg === "-a" || arg === "--agent") && argv[i + 1]) {
        const val = argv[++i].toLowerCase();
        if (val === "claude" || val === "codex" || val === "agy") {
          agent = val;
          explicitAgent = true;
        }
      } else if (arg === "--model" && argv[i + 1]) {
        rawModel = argv[++i];
      } else if (arg === "--effort" && argv[i + 1]) {
        const parsedEff = parseEffortLevel(argv[++i]);
        if (parsedEff && parsedEff !== "default") {
          effortOverride = parsedEff;
        }
      } else if ((arg === "-m" || arg === "--mode") && argv[i + 1]) {
        const val = argv[++i].toLowerCase();
        if (val === "readonly" || val === "write") {
          mode = val;
        }
      } else {
        promptParts.push(arg);
      }
    }

    let modelOverride: string | undefined;
    if (rawModel) {
      const resolved = resolveModelInput(rawModel, explicitAgent ? agent : undefined);
      modelOverride = resolved.modelId;
      if (!explicitAgent && resolved.agent) {
        agent = resolved.agent;
      }
    }

    const prompt = promptParts.join(" ").trim();
    if (!prompt) {
      console.error(chalk.red("请提供提问内容，例如: xagent ask --model opus-5.5 \"分析当前项目架构\""));
      process.exit(1);
    }

    engine.setMode(mode);
    const printer = createHeadlessPrinter();
    const res = await engine.runSingleTurn(agent, prompt, printer, undefined, {
      modelOverride,
      effortOverride,
    });
    await engine.resetAllSessions();
    process.exit(res.ok ? 0 : 1);
  }

  if (sub === "council") {
    const prompt = argv.slice(1).join(" ").trim();
    if (!prompt) {
      console.error(chalk.red("用法: xagent council \"<需要三方会诊的问题>\""));
      process.exit(1);
    }
    const printer = createHeadlessPrinter();
    await engine.runCouncil(prompt, printer);
    await engine.resetAllSessions();
    return;
  }

  if (sub === "review") {
    const scope = argv.slice(1).join(" ").trim();
    const printer = createHeadlessPrinter();
    await engine.runCrossReview(scope, printer);
    await engine.resetAllSessions();
    return;
  }

  if (sub === "scheduler") {
    console.log(engine.schedulerReport());
    return;
  }

  if (sub === "memory") {
    const result = engine.memory.command(argv.slice(1).join(" "));
    if (result.ok) console.log(result.text);
    else {
      console.error(result.text);
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "tasks") {
    console.log(engine.listTeamTasks(argv[1]));
    return;
  }

  if (sub === "team" || sub === "resume" || sub === "retry") {
    const task = argv.slice(1).join(" ").trim();
    if (!task && sub === "team") {
      console.error(chalk.red("用法: xagent team \"<复杂开发任务>\""));
      process.exit(1);
    }
    const printer = createHeadlessPrinter();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
      const passed = sub === "team"
        ? await engine.runTeamWorkflow(task, printer, controller.signal)
        : await engine.resumeTeamWorkflow(sub, task, printer, controller.signal);
      if (!passed) process.exitCode = controller.signal.aborted ? 130 : 1;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
      await engine.resetAllSessions();
    }
    return;
  }

  if (!process.stdin.isTTY) {
    console.log("检测到当前非交互式 TTY 终端，自动运行 `xagent doctor` 自检：");
    await runHeadlessDoctor(engine);
    await engine.resetAllSessions();
    return;
  }

  const { waitUntilExit } = render(<App cwd={cwd} engine={engine} />, { exitOnCtrlC: false });
  await waitUntilExit();
}

void main();
