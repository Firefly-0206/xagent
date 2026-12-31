export interface SlashCommandSpec {
  command: string;
  usage: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommandSpec[] = [
  { command: "/queue", usage: "/queue add [--after ID] 任务 | plan ID | list | start | pause | resume | retry | skip | move | remove | budget", description: "管理项目任务队列" },
  { command: "/quota", usage: "/quota", description: "查看可用额度、恢复时间和队列预算" },
  { command: "/fix", usage: "/fix --preview | --high | --all | --report 文件.md", description: "只读核查并生成隔离修复草案" },
  { command: "/plan", usage: "/plan [--agents codex,agy] <任务> | list | show | edit | assign | deps | remove | run | delete", description: "只读规划、编辑和执行保存的计划" },
  { command: "/merge", usage: "/merge <任务ID> [--preview | --confirm 确认码]", description: "预览或交付已验收的隔离提交" },
  { command: "/sessions", usage: "/sessions", description: "查看当前项目的本地会话" },
  { command: "/session", usage: "/session new | rename 名称 | resume ID | delete ID --confirm | on | off", description: "管理本地会话与自动保存" },
  { command: "/agents", usage: "/agents [only|enable|disable|all|resume] [助手...]", description: "管理启用的助手，恢复暂停的账号" },
  { command: "/models", usage: "/models [list|refresh]", description: "查看或刷新模型目录" },
  { command: "/auto", usage: "/auto [--preview] <任务>", description: "本地选择问答、审查、会诊或团队开发，preview 仅预览" },
  { command: "/trust", usage: "/trust [once|allow|revoke]", description: "查看项目授权、临时写入一次、信任或撤销" },
  { command: "/permissions", usage: "/permissions", description: "查看读写、子代理和隔离设置" },
  { command: "/diff", usage: "/diff [current|任务ID]", description: "最近记录、当前工作区改动或隔离任务差异" },
  { command: "/undo", usage: "/undo [list|--confirm 回退点ID]", description: "查看历史、预览或逐次撤销最近的改动" },
  {
    command: "/help",
    usage: "/help",
    description: "查看所有斜杠命令、@点名语法与快捷键说明",
  },
  {
    command: "/doctor",
    usage: "/doctor",
    description: "检测 Claude Code、Codex 与 Antigravity 官方客户端就绪状态",
  },
  {
    command: "/agent",
    usage: "/agent <claude|codex|agy>",
    description: "切换默认主控 Agent（也可在消息前加 @claude / @codex / @agy 临时指定）",
  },
  {
    command: "/model",
    usage: "/model [auto|模型名或 <agent> <模型名>]",
    description: "打开可视化模型选择器，或直接切换如 Opus 5.5 / Gemini 4 Carbon / GPT-6 Astra",
  },
  {
    command: "/effort",
    usage: "/effort [auto|low|medium|high|xhigh|max|default]",
    description: "设置模型思考推理强度（也可写 /effort agy medium 单独指定某端）",
  },
  {
    command: "/mode",
    usage: "/mode [readonly|write]",
    description: "切换权限模式（只读规划 vs 允许读写执行，快捷键 Shift+Tab）",
  },
  {
    command: "/subagents",
    usage: "/subagents [on|off|install-agy]",
    description: "管理跨模型子代理 MCP 挂载（让主控在思考中自主拉起其他模型作为子代理）",
  },
  {
    command: "/council",
    usage: "/council <问题或方案>",
    description: "三方并行会诊：同时调用所有可用模型独立分析，再由主控汇总共识（等同 @all）",
  },
  {
    command: "/review",
    usage: "/review [路径或说明 | --changed | --staged | --since REF | --last | --task ID | --history]",
    description: "异构交叉代码审查：多模型并行审查 Git 变更/代码并按严重等级去重合并",
  },
  {
    command: "/team",
    usage: "/team [--preview] <复杂开发任务> 或 /team clean [--confirm 清理码]",
    description: "多 Agent 流水线：架构拆解 → Worktree/分步编码 → 异构模型交叉验收 → 按验收意见修复并复验",
  },
  {
    command: "/memory",
    usage: "/memory [stats|compact|export|search|其他操作]",
    description: "查看、添加、编辑或删除项目长期记忆，确认修复经验与预览上下文",
  },
  {
    command: "/tasks",
    usage: "/tasks [ID]",
    description: "列出当前项目的团队任务、进度和 ID",
  },
  {
    command: "/resume",
    usage: "/resume [ID]",
    description: "从保存点继续指定任务，默认最近中断或未通过的任务",
  },
  {
    command: "/retry",
    usage: "/retry [ID]",
    description: "重试未通过的团队任务，跳过已成功的步骤",
  },
  {
    command: "/panel",
    usage: "/panel",
    description: "查看本次启动最近一次团队运行的分工、耗时、用量和验收结果",
  },
  {
    command: "/scheduler",
    usage: "/scheduler [on|off]",
    description: "查看或切换 /team 智能分工和故障接手",
  },
  {
    command: "/worktree",
    usage: "/worktree [on|off]",
    description: "开关 /team 模式下的 Git Worktree 独立分支并发隔离",
  },
  {
    command: "/status",
    usage: "/status",
    description: "查看各端活跃 Session ID、共享上下文黑板统计与工作区状态",
  },
  {
    command: "/budget", usage: "/budget [eco|balanced|quality|calls|tokens|parallel|fixes|reset]", description: "查看或调整每次任务的预算",
  },
  { command: "/expand", usage: "/expand", description: "展开最近一条折叠回复" },
  {
    command: "/usage",
    usage: "/usage [today|week|month|project]",
    description: "查看本次启动以来各端的调用轮数与 token 用量，以及 agy 剩余额度",
  },
  {
    command: "/clear",
    usage: "/clear",
    description: "清空当前共享黑板并重置已启用助手的会话上下文",
  },
  {
    command: "/exit",
    usage: "/exit",
    description: "安全退出 XAgent CLI",
  },
];

export const MENTION_SUGGESTIONS = [
  { token: "@claude ", description: "本轮指定由官方 Claude Code 执行" },
  { token: "@claude:opus-5.5 ", description: "本轮指定 Claude Opus 5.5 执行" },
  { token: "@claude:fable ", description: "本轮指定 Claude Fable 5.2 执行" },
  { token: "@codex ", description: "本轮指定由官方 OpenAI Codex 执行" },
  { token: "@codex:6.3astra ", description: "本轮指定 Codex GPT-6.3 Astra 执行" },
  { token: "@codex:astra ", description: "本轮指定 Codex GPT-6.2 Astra 执行" },
  { token: "@agy ", description: "本轮指定由官方 Google Antigravity 执行" },
  { token: "@agy:helium ", description: "本轮指定 Gemini Helium 执行" },
  { token: "@agy:carbon ", description: "本轮指定 Antigravity Gemini 4 Carbon 执行" },
  { token: "@agy:neon ", description: "本轮指定 Antigravity Gemini 4 Neon 执行" },
  { token: "@all ", description: "本轮并发调用所有已就绪模型会诊并汇总共识" },
];

export function matchSuggestions(input: string, enabled?: readonly string[]): Array<{ label: string; desc: string }> {
  if (input.startsWith("/") && !input.includes(" ")) {
    const q = input.toLowerCase();
    const exact = SLASH_COMMANDS.filter(c => c.command.startsWith(q))
      .sort((a,b) => Number(b.command === q) - Number(a.command === q));
    return (exact.length ? exact : SLASH_COMMANDS.filter(c => {
      let index = 0;
      for (const ch of c.command) if (ch === q[index]) index++;
      return index === q.length;
    })).map((c) => ({
      label: c.usage,
      desc: c.description,
    }));
  }
  if (input.startsWith("@") && !input.includes(" ")) {
    const q = input.toLowerCase();
    return MENTION_SUGGESTIONS.filter((m) => m.token.trim().startsWith(q) &&
      (!enabled || m.token === "@all " || enabled.includes(m.token.slice(1).split(/[: ]/)[0]))).map((m) => ({
      label: m.token.trim(),
      desc: m.description,
    }));
  }
  return [];
}
