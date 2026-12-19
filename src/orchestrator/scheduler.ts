import { z } from "zod";
import { stripVTControlCharacters } from "node:util";
import { isQuotaError } from "../providers/quota.js";
import type { AgentId, RunTurnResult, TeamSubtask } from "../types.js";

export const kinds = z.enum(["architecture", "frontend", "backend", "tests", "docs", "general"]);
export type TaskKind = z.infer<typeof kinds>;
export const attemptSchema = z.object({
  agent: z.enum(["claude", "codex", "agy"]),
  model: z.string(),
  kind: kinds,
  ok: z.boolean(),
});
export type Attempt = z.infer<typeof attemptSchema>;

const names = { architecture: "架构", frontend: "前端", backend: "后端", tests: "测试", docs: "文档", general: "通用" };

export function summarizeAttempts(history: Attempt[]): string {
  const groups = new Map<string, { total: number; ok: number }>();
  for (const attempt of history) {
    const model = stripVTControlCharacters(attempt.model).replace(/\s+/g, " ");
    const key = `${names[attempt.kind]} · ${attempt.agent} (${model})`;
    const counts = groups.get(key) ?? { total: 0, ok: 0 };
    if (counts.total >= 20) continue;
    counts.total++;
    if (attempt.ok) counts.ok++;
    groups.set(key, counts);
  }
  if (!groups.size) return "暂无执行记录，按默认分工和配置调度。";
  return ["近期执行成功次数 / 尝试次数（每组满 3 次参与评分）",
    ...Array.from(groups, ([key, counts]) => `${key}  ${counts.ok}/${counts.total}`)].join("\n");
}

export function handoffReason(result: RunTurnResult): string | undefined {
  if (result.ok || result.permissionDenials?.length || result.toolCalls.length) return undefined;
  const message = result.error ?? "";
  if (/permission denied|not authorized|forbidden|cancelled|canceled|已取消|权限不足/i.test(message)) return undefined;
  if (isQuotaError(message)) return "额度用完";
  if (/\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|connect ETIMEDOUT|network unreachable)\b/i.test(message)) return "连接失败";
  return undefined;
}
const patterns: [TaskKind, RegExp][] = [
  ["tests", /单测|测试|回归|\b(tests?|testing|spec|vitest|jest|pytest)\b/i],
  ["docs", /文档|说明书|\b(readme|docs?|documentation|mdx?)\b/i],
  ["frontend", /前端|界面|样式|组件|\b(ui|ux|frontend|css|tsx|jsx|vue|html|react)\b/i],
  ["architecture", /架构|模块拆分|系统设计|\b(architecture|architectural|redesign)\b/i],
  ["backend", /后端|数据库|接口|服务端|\b(api|backend|database|server|sql|endpoint)\b/i],
];

export function classifyTask(sub: TeamSubtask): TaskKind {
  for (const text of [sub.title, ...(sub.filesHint ?? []), sub.prompt]) {
    const match = patterns.find(([, pattern]) => pattern.test(text));
    if (match) return match[0];
  }
  return "general";
}

export interface Candidate {
  id: AgentId;
  model: string;
  remaining?: number;
}

// Starting preferences, not measured model benchmarks. An explicit project preference wins over these.
const defaults: Partial<Record<TaskKind, AgentId>> = {
  architecture: "claude", frontend: "agy", backend: "codex", tests: "codex", docs: "agy",
};

export function rankAgents(
  sub: TeamSubtask, candidates: Candidate[], history: Attempt[],
  load: Map<AgentId, number>, preferences: Partial<Record<TaskKind, AgentId>> = {}
) {
  const kind = classifyTask(sub);
  const preferred = preferences[kind] ?? defaults[kind];
  return candidates.filter(c => c.remaining !== 0).map(({ id, model, remaining }) => {
    const reasons = [names[kind]];
    let score = 0;
    if (sub.assignee === id) {
      score += 4;
      reasons.push("规划建议");
    }
    const family = id !== "agy" ? id : /^claude/i.test(model) ? "claude" : /^gpt/i.test(model) ? "codex" : id;
    if (preferred === (preferences[kind] ? id : family)) {
      score += preferences[kind] ? 8 : kind === "tests" || kind === "docs" ? 3 : 5;
      reasons.push(preferences[kind] ? "配置偏好" : "默认分工");
    }
    // Only compare like-for-like attempts. A small sample should not lock out other agents.
    const samples = history.filter(h => h.kind === kind && h.agent === id && h.model === model).slice(0, 20);
    if (samples.length >= 3) {
      const successes = samples.filter(h => h.ok).length;
      score += 8 * ((successes + 1) / (samples.length + 2) - 0.5);
      reasons.push(`同类执行成功 ${successes}/${samples.length}`);
    }
    if (remaining !== undefined) {
      score -= remaining <= 10 ? 10 : remaining <= 25 ? 4 : 0;
      reasons.push(`额度剩余 ${remaining}%`);
    }
    const assigned = load.get(id) ?? 0;
    score -= assigned * 2;
    if (assigned) reasons.push(`已分配 ${assigned} 项`);
    return { id, model, score, reasons };
  }).sort((a, b) => b.score - a.score || Number(b.id === sub.assignee) - Number(a.id === sub.assignee));
}

export class TeamScheduler {
  private readonly load = new Map<AgentId, number>();
  constructor(
    readonly candidates: Candidate[], private readonly history: Attempt[],
    private readonly preferences: Partial<Record<TaskKind, AgentId>>,
    private readonly note: (text: string) => void
  ) {}

  assign(sub: TeamSubtask, keepOwner: boolean) {
    const ranked = rankAgents(sub, this.candidates, this.history, this.load, this.preferences);
    const owner = keepOwner && ranked.find(c => c.id === sub.assignee);
    const chosen = owner || ranked[0];
    if (!chosen) throw Error("没有可用的执行 Agent");
    this.load.set(chosen.id, (this.load.get(chosen.id) ?? 0) + 1);
    const previous = sub.assignee;
    sub.assignee = chosen.id;
    const summary = ranked.map(c => c.id + " " + c.score.toFixed(1)).join(" / ");
    this.note(`[${sub.id}] ${previous === chosen.id ? "" : previous + " → "}${chosen.id}（${chosen.reasons.join("、")}${owner ? "、沿用原分工" : ""}） · ${summary}`);
  }

  replacement(sub: TeamSubtask, blocked: Set<AgentId>): AgentId | undefined {
    const eligible = this.candidates.filter(c => c.id !== sub.assignee && !blocked.has(c.id));
    const next = rankAgents(sub, eligible, this.history, this.load, this.preferences)[0];
    if (!next) return undefined;
    this.load.set(sub.assignee, Math.max(0, (this.load.get(sub.assignee) ?? 0) - 1));
    this.load.set(next.id, (this.load.get(next.id) ?? 0) + 1);
    return next.id;
  }
}
