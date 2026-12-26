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
            filesHint: { type: "array", items: { type: "string" } },
          },
          required: ["id", "title", "assignee", "prompt", "filesHint"],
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
  if (!parsed.success) return undefined;

  const usedIds = new Set<string>();
  return parsed.data.subtasks.map((task, idx) => {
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
}

/** Readable version of a /team plan, shown instead of the planner's JSON. */
export function renderTeamPlan(subtasks: TeamSubtask[], summary?: string): string {
  return [
    ...(summary ? [summary, ""] : []),
    `拆分为 ${subtasks.length} 个子任务：`,
    ...subtasks.flatMap((sub, i) => [
      `${i + 1}. [${sub.id}] ${sub.title} → ${AGENT_META[sub.assignee].name}`,
      ...(sub.filesHint && sub.filesHint.length > 0 ? [`   涉及：${sub.filesHint.join("、")}`] : []),
    ]),
  ].join("\n");
}
