import { AGENT_META, type RunTurnResult, type TeamSubtask } from "../types.js";
import { headAndTail } from "./blackboard.js";
import type { TeamIssue } from "./team-verify.js";

export interface TeamProblem {
  sub: TeamSubtask;
  problem: string;
}

export function teamSubtaskSection(sub: TeamSubtask, res: RunTurnResult, problem?: string): string[] {
  return [
    `### 子任务 ${sub.id}: ${sub.title} (${AGENT_META[sub.assignee].name})`,
    ...(problem ? [`⚠ 未完成：${problem}`] : []),
    `执行结果:\n${headAndTail(res.text, 2000)}`,
  ];
}

/** For a re-check: what the previous round asked to fix, so the verifier checks each one. */
export function recheckLines(previous: TeamIssue[]): string[] {
  if (previous.length === 0) return [];
  return [
    "\n这是修复后的复验。上一轮验收要求修复以下问题，请逐条核实是否已经修好，并检查修复有没有引入新问题；已修好的不要再列出，同一问题的剩余部分不要提高严重程度：",
    ...previous.map((i, idx) => `${idx + 1}. [${i.subtask}] ${i.file ? `${i.file} — ` : ""}${i.title}`),
  ];
}

export function groupIssuesBySubtask(subtasks: TeamSubtask[], issues: TeamIssue[]): Array<[TeamSubtask, TeamIssue[]]> {
  return subtasks
    .map((sub) => [sub, issues.filter((i) => i.subtask === sub.id)] as [TeamSubtask, TeamIssue[]])
    .filter(([, list]) => list.length > 0);
}

export function problemLinesForVerifier(problems: TeamProblem[]): string[] {
  if (problems.length === 0) return [];
  return [
    "\n⚠ 以下子任务的执行失败或有操作被权限拦截，其要求很可能没有落地，请逐一核实并在结论中明确指出：",
    ...problems.map((p) => `- [${p.sub.id}] ${p.sub.title}：${p.problem}`),
  ];
}
