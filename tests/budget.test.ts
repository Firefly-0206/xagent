import "./task-env.js";
import { expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TaskBudget } from "../src/orchestrator/budget.js";
import { saveUsage, usageHistory } from "../src/orchestrator/usage-history.js";
import { parseCli } from "../src/cli-args.js";
import type { RunTurnResult } from "../src/types.js";

const opts = { cwd: ".", mode: "readonly", prompt: "private-prompt" } as const;
const result: RunTurnResult = { agent:"codex", durationMs:125, text:"private-answer", thinking:"", toolCalls:[], ok:true };

it("reserves slots before dispatch, resets per workflow and stops queued calls", async () => {
  const budget = new TaskBudget({ parallel:2, calls:3 });
  let peak = 0, active = 0;
  const call = () => budget.dispatch("codex",opts,async () => {
    peak = Math.max(++active,peak);
    await new Promise(r => setTimeout(r,5));
    active--;
    return result;
  });
  const batch = await budget.run(() => Promise.all(Array.from({length:12},call)));
  expect(peak).toBe(2);
  expect(batch.filter(r => r.notDispatched)).toHaveLength(9);
  expect(budget.label()).toContain("3 次用量未知");
  expect((await budget.run(call)).ok).toBe(true);
});

it("stops on known token totals and rejects invalid budget settings", async () => {
  const budget = new TaskBudget({ strategy:"eco", tokens:10 });
  expect(() => budget.command("parallel 0")).toThrow();
  const call = () => budget.dispatch("codex",opts,async () => ({...result,
    usage:{inputTokens:8,outputTokens:2,cachedInputTokens:5,reasoningTokens:1}}));
  const batch = await budget.run(() => Promise.all([call(),call()]));
  expect(batch[1].notDispatched).toBe(true);
  expect(budget.label()).toContain("10/10 tokens");
});

it("keeps model content out of usage logs", () => {
  const root = mkdtempSync(join(tmpdir(),"xagent-usage-"));
  vi.stubEnv("XAGENT_USAGE_DIR",root);
  try {
    saveUsage(root,result);
    const raw = readFileSync(join(root,readdirSync(root)[0]),"utf8");
    expect(raw).not.toContain("private");
    expect(raw).not.toContain(root);
    for (const range of ["today","week","month","project"]) expect(usageHistory(root,range)).toContain("用量未知");
    expect(usageHistory(process.cwd(),"project")).toContain("暂无记录");
  } finally { vi.unstubAllEnvs(); rmSync(root,{ recursive:true,force:true }); }
});

it("does not let preview consume grants or reinterpret literal input", () => {
  const parsed = parseCli(["team","--agents","codex,agy","work","--preview","--max-calls","2"]);
  expect(parsed.preview).toBe(true);
  expect(parsed.budget.calls).toBe(2);
  expect(parsed.args).toEqual(["work"]);
  expect(parseCli(["team","--","--preview"]).preview).toBe(false);
  expect(() => parseCli(["team","--preview","--allow-once","test"])).toThrow();
  expect(() => parseCli(["team","--preview","clean"])).toThrow();
});
