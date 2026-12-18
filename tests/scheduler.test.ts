import { expect, it } from "vitest";
import { classifyTask, handoffReason, rankAgents, TeamScheduler, type Candidate, type Attempt } from "../src/orchestrator/scheduler.js";
import type { RunTurnResult, TeamSubtask } from "../src/types.js";

const job: TeamSubtask = { id: "api", title: "后端接口", assignee: "claude", prompt: "write it" };
const candidates: Candidate[] = [
  { id: "claude", model: "default" }, { id: "codex", model: "default" }, { id: "agy", model: "default" },
];

it("never retries refusals, cancellation, tool activity or ordinary errors as transient failures", () => {
  const failure: RunTurnResult = {
    agent: "codex", ok: false, text: "", error: "ECONNREFUSED", toolCalls: [], thinking: "", durationMs: 1,
  };
  expect(handoffReason(failure)).toBe("连接失败");
  expect(handoffReason({ ...failure, error: "quota exceeded" })).toBe("额度用完");
  expect(handoffReason({ ...failure, error: "cancelled: ECONNREFUSED" })).toBeUndefined();
  expect(handoffReason({ ...failure, error: "compile failed" })).toBeUndefined();
  expect(handoffReason({ ...failure, permissionDenials: [{ toolName: "shell", detail: "denied" }] })).toBeUndefined();
  expect(handoffReason({ ...failure, toolCalls: [{ toolName: "shell", summary: "ran" }] })).toBeUndefined();
});

it("recognizes task titles and file hints, and lets explicit preferences override defaults", () => {
  expect(classifyTask({ ...job, title: "补充单元测试" })).toBe("tests");
  expect(classifyTask({ ...job, title: "update", filesHint: ["src/ui/App.tsx"] })).toBe("frontend");
  expect(classifyTask({ ...job, title: "架构设计" })).toBe("architecture");
  expect(rankAgents(job, candidates, [], new Map())[0].id).toBe("codex");
  expect(rankAgents(job, candidates, [], new Map(), { backend: "agy" })[0].id).toBe("agy");
});

it("uses only enough matching history for the selected model and task kind", () => {
  const failure: Attempt = { agent: "codex", model: "default", kind: "backend", ok: false };
  const best = (history: Attempt[]) => rankAgents(job, candidates, history, new Map())[0].id;
  expect(best([failure, failure])).toBe("codex");
  expect(best([failure, failure, { ...failure, model: "other" }])).toBe("codex");
  expect(best([failure, failure, { ...failure, kind: "tests" }])).toBe("codex");
  expect(best([failure, failure, failure])).toBe("claude");
});

it("skips exhausted agents, penalizes scarce quota and does not penalize missing data", () => {
  const ranked = rankAgents(job, [
    { ...candidates[0], remaining: 0 }, { ...candidates[1], remaining: 5 }, candidates[2],
  ], [], new Map());
  expect(ranked.map(c => c.id)).toEqual(["agy", "codex"]);
});

it("balances new work while retaining a healthy owner on resume", () => {
  const scheduler = new TeamScheduler(candidates, [], {}, () => {});
  const jobs = [{ ...job }, { ...job }, { ...job }];
  scheduler.assign(jobs[0], false);
  scheduler.assign(jobs[1], false);
  scheduler.assign(jobs[2], true);
  expect(jobs.map(s => s.assignee)).toEqual(["codex", "claude", "claude"]);
  expect(scheduler.replacement(jobs[0], new Set(["claude"]))).toBe("agy");
});
