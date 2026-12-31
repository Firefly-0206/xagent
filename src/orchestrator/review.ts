import { z } from "zod";
import { AGENT_META, type AgentId } from "../types.js";

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type Severity = (typeof SEVERITIES)[number];

/**
 * Reviewer answer schema, in the strict subset all three CLIs accept
 * (every property required, nullable instead of optional, no extra properties).
 */
export const REVIEW_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: [...SEVERITIES] },
          file: { type: "string" },
          line: { type: ["integer", "null"] },
          title: { type: "string" },
          detail: { type: "string" },
          suggestion: { type: "string" },
        },
        required: ["severity", "file", "line", "title", "detail", "suggestion"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "findings"],
  additionalProperties: false,
};

export const FindingSchema = z.object({
  severity: z.enum(SEVERITIES),
  file: z.string(),
  line: z.number().int().nullable(),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string(),
}).refine(f => !!(f.title.trim() || f.detail.trim() || f.suggestion.trim()));

const ReviewSchema = z.object({
  summary: z.string().trim().min(1),
  findings: z.array(FindingSchema),
});

export type ReviewFinding = z.infer<typeof FindingSchema>;
export type ReviewReport = z.infer<typeof ReviewSchema>;

export function parseReviewReport(value: unknown): ReviewReport | undefined {
  const parsed = ReviewSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export interface MergedFinding extends ReviewFinding {
  reporters: AgentId[];
  /** Whose wording the title/detail/suggestion currently are. */
  describedBy: AgentId;
  /** Other reviewers' wording for what was judged to be the same spot. */
  alsoDescribedAs: Array<{ agent: AgentId; title: string }>;
}

const severityRank = (s: Severity) => SEVERITIES.indexOf(s);

function normalizeFile(file: string): string {
  const normalized = file
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function titleGrams(title: string): string[] {
  // Character bigrams work for Chinese and English titles alike; punctuation is noise.
  const t = title.toLowerCase().replace(/[\s`'"“”‘’：:，,、。.；;（）()\-_/]+/g, "");
  const grams: string[] = [];
  for (let i = 0; i < t.length - 1; i++) grams.push(t.slice(i, i + 2));
  return grams;
}

/** Dice coefficient of title bigrams, 0..1. */
export function titleSimilarity(a: string, b: string): number {
  if (!a.trim() || !b.trim()) return 0;
  const A = titleGrams(a);
  const B = titleGrams(b);
  if (A.length === 0 || B.length === 0) {
    return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
  }
  const pool = new Map<string, number>();
  for (const g of A) pool.set(g, (pool.get(g) ?? 0) + 1);
  let hits = 0;
  for (const g of B) {
    const n = pool.get(g) ?? 0;
    if (n > 0) {
      hits++;
      pool.set(g, n - 1);
    }
  }
  return (2 * hits) / (A.length + B.length);
}

/**
 * Calibrated on a real Claude Code + Codex review of the same file: true duplicates scored
 * 0.26–0.87, the closest unrelated pair 0.18.
 */
export const SIMILARITY_THRESHOLD = 0.25;
/** Reviewers often cite neighbouring lines for the same issue; title similarity decides. */
const LINE_TOLERANCE = 10;

function mergeScore(entry: MergedFinding, f: ReviewFinding): number {
  if (normalizeFile(entry.file) !== normalizeFile(f.file)) return 0;
  if (entry.line !== null && f.line !== null && Math.abs(entry.line - f.line) > LINE_TOLERANCE) return 0;
  if (entry.line !== f.line && entry.title === f.title &&
      (entry.detail !== f.detail || entry.suggestion !== f.suggestion)) return 0;
  const score = Math.max(
    titleSimilarity(entry.title, f.title),
    ...entry.alsoDescribedAs.map((alt) => titleSimilarity(alt.title, f.title))
  );
  return score >= SIMILARITY_THRESHOLD ? score : 0;
}

/**
 * Deduplicate findings across reviewers without another model call. Conservative on purpose:
 * a reviewer's own findings never merge with each other, each merged entry takes at most one
 * finding per reviewer, and a match needs the same file, nearby lines and similar titles.
 * Nothing is dropped: other reviewers' wording is kept, at the most severe rating given.
 */
export function mergeReviewFindings(reports: Array<{ agent: AgentId; report: ReviewReport }>): MergedFinding[] {
  const merged: MergedFinding[] = [];
  for (const { agent, report } of reports) {
    const open = merged.filter((m) => !m.reporters.includes(agent));
    const pairs: Array<{ fi: number; entry: MergedFinding; score: number }> = [];
    report.findings.forEach((f, fi) => {
      for (const entry of open) {
        const score = mergeScore(entry, f);
        if (score > 0) pairs.push({ fi, entry, score });
      }
    });
    // Best matches first, each finding and each entry used at most once.
    pairs.sort((a, b) => b.score - a.score);
    const usedFindings = new Set<number>();
    const usedEntries = new Set<MergedFinding>();
    for (const { fi, entry } of pairs) {
      if (usedFindings.has(fi) || usedEntries.has(entry)) continue;
      usedFindings.add(fi);
      usedEntries.add(entry);
      absorb(entry, report.findings[fi], agent);
    }
    report.findings.forEach((f, fi) => {
      if (!usedFindings.has(fi)) {
        merged.push({ ...f, reporters: [agent], describedBy: agent, alsoDescribedAs: [] });
      }
    });
  }
  return merged.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      b.reporters.length - a.reporters.length ||
      normalizeFile(a.file).localeCompare(normalizeFile(b.file)) ||
      (a.line ?? 0) - (b.line ?? 0)
  );
}

function absorb(entry: MergedFinding, f: ReviewFinding, agent: AgentId): void {
  entry.reporters.push(agent);
  entry.line ??= f.line;
  if (severityRank(f.severity) < severityRank(entry.severity)) {
    // Lead with the most severe description; keep the previous one as an alternative.
    if (titleSimilarity(entry.title, f.title) < 1) entry.alsoDescribedAs.push({ agent: entry.describedBy, title: entry.title });
    Object.assign(entry, {
      describedBy: agent,
      severity: f.severity,
      title: f.title,
      detail: f.detail,
      suggestion: f.suggestion,
      line: f.line ?? entry.line,
    });
  } else if (titleSimilarity(entry.title, f.title) < 1) {
    entry.alsoDescribedAs.push({ agent, title: f.title });
  }
}

const location = (f: ReviewFinding) => (f.line !== null ? `${f.file}:${f.line}` : f.file);

/** One reviewer's report as readable markdown (shown instead of its raw JSON). */
export function renderReviewReport(report: ReviewReport): string {
  const lines = [report.summary.trim()];
  if (report.findings.length === 0) {
    lines.push("", "未发现问题。");
  }
  for (const f of [...report.findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))) {
    lines.push("", `**[${f.severity}] ${location(f)}** — ${f.title}`, f.detail.trim());
    if (f.suggestion.trim()) lines.push(`建议：${f.suggestion.trim()}`);
  }
  return lines.join("\n");
}

export function renderMergedReview(
  merged: MergedFinding[],
  reports: Array<{ agent: AgentId; report: ReviewReport }>
): string {
  const shared = merged.filter((m) => m.reporters.length > 1).length;
  const counts = SEVERITIES.map((s) => [s, merged.filter((m) => m.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${s} ${n}`)
    .join(" · ");
  const lines = [
    `## 交叉审查合并结果：${merged.length} 个问题${counts ? `（${counts}）` : ""}，其中 ${shared} 个由多个模型共同发现`,
  ];
  merged.forEach((m, i) => {
    const who = m.reporters.map((a) => AGENT_META[a].name).join("、");
    lines.push("", `### ${i + 1}. [${m.severity}] ${location(m)} — ${m.title}`, `发现者：${who}`, m.detail.trim());
    if (m.suggestion.trim()) lines.push(`建议：${m.suggestion.trim()}`);
    for (const alt of m.alsoDescribedAs) {
      lines.push(`（${AGENT_META[alt.agent].name} 的描述：${alt.title}）`);
    }
  });
  lines.push("", "### 各审查者总结");
  for (const { agent, report } of reports) {
    lines.push(`- ${AGENT_META[agent].name}：${report.summary.trim()}`);
  }
  return lines.join("\n");
}
