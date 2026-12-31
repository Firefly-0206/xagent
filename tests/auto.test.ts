import { expect, it } from "vitest";
import { routeAuto } from "../src/orchestrator/auto.js";
import { parseCli } from "../src/cli-args.js";
import { normalizeTeamPlan } from "../src/orchestrator/team-plan.js";

it("chooses local workflows conservatively", () => {
  expect(routeAuto("不要修改，解释如何修复")).toMatchObject({ kind: "ask", mode: "readonly" });
  expect(routeAuto("修复不能登录的问题").mode).toBe("write");
  expect(routeAuto("修复退格键")).toMatchObject({ kind: "ask", mode: "write" });
  expect(routeAuto("review this diff").kind).toBe("review");
  expect(routeAuto("讨论架构").kind).toBe("council");
  expect(routeAuto("实现前后端登录并补测试").kind).toBe("team");
  for (const prompt of ["不能修改代码", "请勿修改文件", "不可修改代码", "do not refactor this module", "无需修改代码", "别修复，先看看", "review without making a fix", "只分析如何实现"]) {
    expect(routeAuto(prompt).mode).toBe("readonly");
  }
  expect(routeAuto("看看").mode).toBe("readonly");
  expect(parseCli(["auto", "--preview", "fix it"])).toMatchObject({ preview: true, args: ["fix it"] });
  expect(parseCli(["auto", "--", "--preview", "--allow-once"])).toMatchObject({ preview: false, once: false });
  expect(() => parseCli(["auto", "--preview"])).toThrow();
});

it("rejects ambiguous, missing or cyclic dependencies and normalizes references", () => {
  const step = (id: string, ...dependsOn: string[]) => ({ id, dependsOn, title: id, prompt: id, assignee: "codex" });
  const plan = (...subtasks: unknown[]) => normalizeTeamPlan({ subtasks }, ["codex"]);
  expect(() => plan(step("a", "b"), step("b", "a"))).toThrow();
  expect(() => plan(step("a", "c"))).toThrow();
  expect(() => plan(step("a"), step("a"), step("b", "a"))).toThrow();
  expect(plan(step("b", "a/c"), step("a/c"))?.[1].dependsOn).toEqual(["a-c"]);
});

it.each(["不进行任何修改，给出分析报告", "请审查这次修改", "检查刚才的修复", "Please review this fix", "Review the update and report issues"])("keeps review requests read-only: %s", text => {
  expect(routeAuto(text).mode).toBe("readonly");
});

it.each(["只讨论实现方案","先分析修复方案","Compare ways to implement caching","Discuss fixing this issue"])("keeps consultation read-only: %s",prompt=>{
  expect(routeAuto(prompt).mode).toBe("readonly");
});

it.each(["查看修改历史","阅读更新日志","别再修复了","评估重构成本","summarize the latest update"])("routes queries and stop requests read-only: %s",prompt=>{
  expect(routeAuto(prompt).mode).toBe("readonly");
});
it.each(["queue add","queue move","queue frobnicate","queue budget calls abc","plan show","plan assign"])("rejects invalid syntax before startup: %s",text=>{
  expect(()=>parseCli(text.split(" "))).toThrow(/参数/);
});
