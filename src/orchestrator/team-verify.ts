import { parseJsonLoose } from "../providers/structured.js";
import { z } from "zod";
import { AGENT_META, type TeamSubtask } from "../types.js";

export const TEAM_SEVERITIES = ["must_fix", "should_fix", "optional"] as const;
export type TeamSeverity = (typeof TEAM_SEVERITIES)[number];

const SEVERITY_LABEL: Record<TeamSeverity, string> = {
  must_fix: "必须修复",
  should_fix: "建议修复",
  optional: "可选",
};

/**
 * JSON Schema for the verifier's answer, in the strict subset all three CLIs accept
 * (every property required, no extra properties).
 */
export function teamVerifyJsonSchema(subtaskIds: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      summary: { type: "string" },
      issues: {
        type: "array",
        items: {
          type: "object",
          properties: {
            subtask: { type: "string", enum: subtaskIds },
            severity: { type: "string", enum: [...TEAM_SEVERITIES] },
            file: { type: "string" },
            title: { type: "string" },
            detail: { type: "string" },
            fix: { type: "string" },
          },
          required: ["subtask", "severity", "file", "title", "detail", "fix"],
          additionalProperties: false,
        },
      },
      notes: { type: "string" },
    },
    required: ["summary", "issues", "notes"],
    additionalProperties: false,
  };
}

export const IssueSchema = z.object({
  subtask: z.string(),
  severity: z.enum(TEAM_SEVERITIES),
  file: z.string(),
  title: z.string(),
  detail: z.string(),
  fix: z.string(),
});

const VerdictSchema = z.object({
  summary: z.string().trim().min(1),
  issues: z.array(IssueSchema),
  notes: z.string().default(""),
});

export type TeamIssue = z.infer<typeof IssueSchema>;
export type TeamVerdict = z.infer<typeof VerdictSchema>;

/** Prompt lines telling the verifier how to fill the schema. */
export function teamVerifyInstructions(subtasks: TeamSubtask[]): string[] {
  return [
    "\n请按要求的 JSON 结构给出验收结论：",
    "- summary：整体结论与交付总结（几句话）。",
    "- issues：发现的每个问题一条。subtask 填负责修复它的子任务 id（" +
      subtasks.map((s) => s.id).join(" / ") +
      "）；severity 用 must_fix（不修就不能合并：功能缺失、Bug、测试失败）、should_fix（建议合并前处理）或 optional（可选改进）；fix 写具体的修改建议。没有问题就给空数组。",
    "- 严重程度以原始需求为准：需求没有提到的场景、扩展支持或风格偏好，一律标 optional，不要因为它们要求修复。",
    "- notes：合并顺序建议或其他说明，没有就留空字符串。",
  ];
}

/**
 * Validate a verifier answer. Issues naming an unknown subtask go to the subtask whose
 * files mention the issue's file, else to the first subtask, so none is silently dropped.
 */
export function parseTeamVerdict(value: unknown, subtasks: TeamSubtask[], strict=false): TeamVerdict | undefined {
  const parsed = VerdictSchema.safeParse(value);
  if (!parsed.success || subtasks.length === 0) return undefined;
  const ids = new Set(subtasks.map((s) => s.id));
  if (strict && parsed.data.issues.some(i=>!ids.has(i.subtask))) return undefined;
  const norm = (p: string) => {
    const path = p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    return process.platform === "win32" ? path.toLowerCase() : path;
  };
  return {
    ...parsed.data,
    issues: parsed.data.issues.map((issue) => {
      if (ids.has(issue.subtask)) return issue;
      const file = norm(issue.file);
      const hints = subtasks.flatMap(s => (s.filesHint ?? []).map(h => ({ s, path: norm(h) })))
        .filter(h => h.path).sort((a, b) => b.path.length - a.path.length);
      const owner = (hints.find(h => file === h.path || file.startsWith(h.path + "/")) ??
        hints.find(h => file.endsWith("/" + h.path)))?.s;
      return { ...issue, subtask: (owner ?? subtasks[0]).id };
    }),
  };
}

/** Parse the structured answer, or a JSON object in the answer text for backends without it. */
export function extractTeamVerdict(
  structured: unknown,
  text: string,
  subtasks: TeamSubtask[], strict=false
): TeamVerdict | undefined {
  const fromStructured = parseTeamVerdict(structured, subtasks,strict);
  if (structured != null) return fromStructured;
  return parseTeamVerdict(parseJsonLoose(text), subtasks,strict);
}

/** Issues the fix round acts on; optional ones are only reported. */
export function issuesToFix(verdict: TeamVerdict): TeamIssue[] {
  return verdict.issues.filter((i) => i.severity !== "optional");
}

export function renderTeamVerdict(verdict: TeamVerdict, subtasks: TeamSubtask[]): string {
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const counts = TEAM_SEVERITIES.map((s) => [s, verdict.issues.filter((i) => i.severity === s).length] as const);
  const blocking = issuesToFix(verdict).length;
  const countText = counts
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${SEVERITY_LABEL[s]} ${n}`)
    .join(" · ");
  const lines = [
    `验收结论：${blocking > 0 ? "需要修复" : "通过"}${countText ? `（${countText}）` : ""}`,
    "",
    verdict.summary.trim(),
  ];
  const describe = (issue: TeamIssue, idx: number) => {
    const sub = byId.get(issue.subtask);
    const owner = sub ? `${sub.id} · ${AGENT_META[sub.assignee].name}` : issue.subtask;
    return [
      `${idx + 1}. [${SEVERITY_LABEL[issue.severity]}] [${owner}] ${issue.file ? `${issue.file} — ` : ""}${issue.title}`,
      ...(issue.detail.trim() ? [`   ${issue.detail.trim()}`] : []),
      ...(issue.fix.trim() ? [`   建议：${issue.fix.trim()}`] : []),
    ];
  };
  const toFix = issuesToFix(verdict);
  const optional = verdict.issues.filter((i) => i.severity === "optional");
  if (toFix.length > 0) lines.push("", "需要修复：", ...toFix.flatMap(describe));
  if (optional.length > 0) lines.push("", "可选改进：", ...optional.flatMap(describe));
  if (verdict.notes.trim()) lines.push("", verdict.notes.trim());
  return lines.join("\n");
}

/** What the subtask's own agent is asked to do in the fix round. */
export function buildTeamFixPrompt(task: string, sub: TeamSubtask, issues: TeamIssue[]): string {
  return [
    `原始需求：\n${task}\n`,
    `你负责的子任务「${sub.title}」已经完成，原来的要求是：\n${sub.prompt}\n`,
    "交叉验收发现了以下需要修复的问题，请在当前工作区修复：",
    ...issues.map((i, idx) =>
      [
        `${idx + 1}. [${SEVERITY_LABEL[i.severity]}] ${i.file ? `${i.file} — ` : ""}${i.title}`,
        ...(i.detail.trim() ? [`   ${i.detail.trim()}`] : []),
        ...(i.fix.trim() ? [`   建议：${i.fix.trim()}`] : []),
      ].join("\n")
    ),
    "",
    "要求：只修改与这些问题相关的代码，必要时补充测试；修复后运行项目已有的测试确认通过；如果认为某条不是问题，说明理由即可。",
  ].join("\n");
}

export function hasFixEvidence(notes:string,ids:string[]) {
  const pieces=notes.split(/\[(F\d+)\]/);
  const covered=new Set<string>();
  for (let i=1;i<pieces.length;i+=2) {
    if (/[\p{L}\p{N}]/u.test(pieces[i+1])) covered.add(pieces[i]);
  }
  return ids.length>0 && ids.every(id=>covered.has(id));
}
