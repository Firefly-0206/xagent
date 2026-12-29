import { MODEL_CATALOG } from "../models.js";
import type { AgentId, EffortLevel } from "../types.js";
import type { TaskBudget } from "./budget.js";
import { classifyTask } from "./scheduler.js";

export function chooseEffort(agent: AgentId, model: string | undefined, prompt: string, strategy: TaskBudget["strategy"]) {
  const kind = classifyTask({ id:"auto", title:prompt, prompt, assignee:agent });
  const base = kind === "architecture" ? 3 : /重构|安全|迁移|refactor|security|migration/i.test(prompt) ? 2 :
    kind === "docs" || /解释|说明|explain/i.test(prompt) ? 0 : 1;
  const target = base + (strategy === "eco" ? -1 : strategy === "quality" ? 1 : 0);
  const levels: EffortLevel[] = ["low","medium","high","xhigh"];
  const supported = MODEL_CATALOG[agent].find(p => p.id === model)?.levels;
  return levels.filter(l => supported?.length ? supported.includes(l) : agent === "codex" || l !== "xhigh")
    .sort((a,b) => Math.abs(levels.indexOf(a)-target) - Math.abs(levels.indexOf(b)-target))[0];
}

export function discoverDefault(agent: AgentId) {
  const preferred = agent === "codex" ? "gpt-6.3-astra" : "gemini-helium";
  return MODEL_CATALOG[agent].find(p => p.source && p.id === preferred)?.id;
}

export function previewTeam(prompt: string, ids: AgentId[], planner: AgentId, reviewer: AgentId | undefined,
  isolated: boolean, budget: TaskBudget, pick: (part: string) => AgentId) {
  const parts = prompt.split(/(?:[\n，,；;]+|并且|以及|\band\b)/i).map(x => x.trim()).filter(Boolean);
  if (!parts.length) throw Error("请提供团队任务。");
  if (parts.length > 5) parts.splice(4, parts.length, parts.slice(4).join("，"));
  const owners = parts.map(pick);
  const check = reviewer && ids.includes(reviewer) ? reviewer : ids.find(id => !owners.includes(id)) ?? ids[0];
  const calls = 2 + parts.length;
  return ["本地预览 · 未调用模型，实际分工取决于健康检查和规划结果",
    "规划 " + (ids.includes(planner) ? planner : ids[0]) + " · 验收 " + check + (owners.includes(check) ? "（含自审）" : ""),
    ...parts.map((part,i) => (i+1) + ". " + owners[i] + " → " + part),
    (isolated ? "Git worktree 隔离" : "直接写入当前目录") + " · 执行需写权限",
    "预计调用 " + calls + "–" + (calls + budget.fixes * (parts.length + 1)) + " 次（不含接手重试） · " + budget.strategy +
    (budget.callLimit && calls > budget.callLimit ? " · 预计超出调用上限" : "")].join("\n");
}
