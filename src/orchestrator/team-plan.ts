import { AGENT_META, type AgentId, type TeamSubtask } from "../types.js";
import { parseJsonLoose } from "../providers/structured.js";
import { TeamPlanSchema } from "./team-state.js";
import { sanitizeRefSegment } from "./worktree.js";

/**
 * JSON Schema for the planner's answer, in the strict subset all three CLIs accept
 * (every property required, no extra properties). Counts are enforced by zod afterwards.
 */
export function teamPlanJsonSchema(agents: AgentId[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      summary: { type: "string" },
      subtasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            assignee: { type: "string", enum: agents },
            prompt: { type: "string" },
            dependsOn: { type: "array", items: { type: "string" } },
            filesHint: { type: "array", items: { type: "string" } },
          },
          required: ["id", "title", "assignee", "prompt", "filesHint", "dependsOn"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "subtasks"],
    additionalProperties: false,
  };
}

export function extractTeamPlanJson(rawText: string, fallbackAgents: AgentId[]): TeamSubtask[] | undefined {
  return normalizeTeamPlan(parseJsonLoose(rawText), fallbackAgents);
}

/** Validate a planner answer (already parsed) and turn it into safe subtasks. */
export function normalizeTeamPlan(value: unknown, fallbackAgents: AgentId[]): TeamSubtask[] | undefined {
  if (!fallbackAgents.length) return undefined;
  const tasks = (value as { subtasks?: unknown } | null)?.subtasks;
  if (Array.isArray(tasks) && tasks.length <= 5) {
    value = { ...value as object, subtasks: tasks.map((sub, index) =>
      typeof sub?.assignee === "string" && !fallbackAgents.includes(sub.assignee)
        ? { ...sub, assignee: fallbackAgents[index % fallbackAgents.length] } : sub) };
  }
  const parsed = TeamPlanSchema.safeParse(value);
  if (!parsed.success) {
    if (Array.isArray(tasks) && tasks.some(t => t?.dependsOn !== undefined && (!Array.isArray(t.dependsOn) || t.dependsOn.length))) throw new Error("依赖计划格式无效，请重新规划。");
    return undefined;
  }

  if (parsed.data.subtasks.some(t => !t.title.trim() || !t.prompt.trim())) throw Error("计划包含空标题或空指令，已停止派发。");
  const usedIds = new Set<string>();
  const normalized: TeamSubtask[] = parsed.data.subtasks.map((task, idx) => {
    const assigned = fallbackAgents.includes(task.assignee)
      ? task.assignee
      : fallbackAgents[idx % fallbackAgents.length];
    // The id comes from model output and ends up in git branch names and paths.
    const baseId = sanitizeRefSegment(task.id, `step-${idx + 1}`);
    let id = baseId;
    let suffix = idx + 1;
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
    usedIds.add(id);
    return {
      id,
      title: task.title,
      assignee: assigned,
      prompt: task.prompt,
      filesHint: task.filesHint,
    };
  });
  parsed.data.subtasks.forEach((task, index) => {
    if (!task.dependsOn?.length) return;
    normalized[index].dependsOn = [...new Set(task.dependsOn)].map(ref => {
      const matches = parsed.data.subtasks.flatMap((t, i) => t.id === ref ? [normalized[i].id] : []);
      if (matches.length !== 1) throw new Error("依赖不存在或名称重复：" + ref);
      return matches[0];
    });
  });
  return orderedTasks(normalized);
}

export function orderedTasks(tasks: TeamSubtask[]): TeamSubtask[] {
  const done = new Set<string>();
  const result: TeamSubtask[] = [];
  while (result.length < tasks.length) {
    const next = tasks.find(t => !done.has(t.id) && t.dependsOn?.every(id => done.has(id)) !== false);
    if (!next) throw new Error("任务依赖成环、缺失或 ID 重复，已停止派发。");
    done.add(next.id);
    result.push(next);
  }
  return result;
}

export function overlaps(tasks: TeamSubtask[]): string[] {
  const ancestors = new Map<string, Set<string>>();
  const files = tasks.map(t => (t.filesHint ?? []).map(path => {
    const key = path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
    return process.platform === "win32" ? key.toLowerCase() : key;
  }).filter(Boolean));
  const warnings: string[] = [];
  tasks.forEach((task, i) => {
    const parents = new Set((task.dependsOn ?? []).flatMap(id => [id, ...(ancestors.get(id) ?? [])]));
    ancestors.set(task.id, parents);
    for (let j = 0; j < i; j++) {
      if (parents.has(tasks[j].id)) continue;
      const common = files[i].find(a => files[j].some(b => a === b || a.startsWith(b + "/") || b.startsWith(a + "/")));
      if (common) warnings.push(tasks[j].id + " / " + task.id + " · " + common);
    }
  });
  return warnings;
}

/** Readable version of a /team plan, shown instead of the planner's JSON. */
export function renderTeamPlan(subtasks: TeamSubtask[], summary?: string): string {
  return [
    ...(summary ? [summary, ""] : []),
    `拆分为 ${subtasks.length} 个子任务：`,
    ...subtasks.flatMap((sub, i) => [
      `${i + 1}. [${sub.id}] ${sub.title} → ${AGENT_META[sub.assignee].name}`,
      ...(sub.dependsOn?.length ? ["   依赖：" + sub.dependsOn.join("、")] : []),
      ...(sub.filesHint && sub.filesHint.length > 0 ? [`   涉及：${sub.filesHint.join("、")}`] : []),
    ]),
  ].join("\n");
}

export function planningPrompt(task: string, available: AgentId[]) {
  return [
    `我们需要多 Agent 协作完成以下开发任务：\n${task}\n`,
    `当前可用的官方执行 Agent 列表：${available.join(", ")}`,
    "请先快速浏览项目结构（只读），然后将任务拆解为 1 到 5 个边界清晰、互不冲突的子任务，并严格输出一个 ```json 代码块，格式如下：",
    "每项 id 唯一。dependsOn 列出必须先完成的子任务 id，无依赖用 []，禁止循环。共享文件尽量按依赖顺序修改。",
    "```json",
    '{',
    '  "summary": "整体架构方案简述",',
    '  "subtasks": [',
    '    {',
    '      "id": "step-1",',
    '      "title": "子任务简短标题",',
    `      "assignee": "${available[0]}",`,
    '      "prompt": "给该执行 Agent 的详细开发指令与边界约束",',
    '      "dependsOn": [],',
    '      "filesHint": ["涉及的文件路径"]',
    '    }',
    '  ]',
    '}',
    "```",
  ].join("\n");
}
