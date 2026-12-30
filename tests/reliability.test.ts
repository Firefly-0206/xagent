import { describe, it, expect } from "vitest";
import { parseCli } from "../src/cli-args.js";
import { parseJsonLoose } from "../src/providers/structured.js";
import { createAgyCliParserState, parseAgyJsonLine } from "../src/providers/agy-events.js";
import { extractTeamVerdict } from "../src/orchestrator/team-verify.js";
import { mergeReviewFindings } from "../src/orchestrator/review.js";
import { routeAuto } from "../src/orchestrator/auto.js";

describe("untrusted model answers", () => {
  const tasks = [{id:"feat",assignee:"codex" as const,title:"feature",prompt:"fix"}];
  const clean = '{"summary":"ok","issues":[],"notes":""}';
  const partial = {summary:"block",issues:[{severity:"must_fix",title:"bug",subtask:"feat"}],notes:""};
  it("never accepts a truncated correction or malformed structured blocker", () => {
    expect(extractTeamVerdict(undefined,clean + '\n{"issues":[{"severity":"must_fix"',tasks)).toBeUndefined();
    expect(extractTeamVerdict(partial,clean,tasks)).toBeUndefined();
    expect(extractTeamVerdict(undefined,clean,tasks)?.issues).toEqual([]);
  });
  it("rejects duplicate keys including escaped spellings while allowing separate objects", () => {
    expect(parseJsonLoose('{"findings":[{}],"findings":[]}')).toBeUndefined();
    expect(parseJsonLoose('{"issues":[{}],"\\u0069ssues":[]}')).toBeUndefined();
    expect(parseJsonLoose('{"a":[{"x":"{}"},{"x":"x"}]}')).toBeDefined();
  });
  it("keeps unrelated findings with empty titles", () => {
    const reports = (["codex","agy"] as const).map(agent => ({agent, report:{summary:"review",findings:[
      {file:"a",line:42,title:"",detail:agent,severity:"HIGH" as const,suggestion:agent} ]}}));
    expect(mergeReviewFindings(reports)).toHaveLength(2);
  });
  it("does not lose an explicit AGY failure with an empty message", () => {
    const state = createAgyCliParserState();
    state.fullText = "interim";
    parseAgyJsonLine('{"event":"result","result":{"status":"ERROR","error":""}}',state);
    expect(state.errorMessage).toContain("ERROR");
  });
});

it("preserves the plan delimiter across selection and budget parsing", () => {
  const args = parseCli(["plan","--agents","codex,agy","--max-calls","1","--","run 0123456789ab"]);
  expect(args.literalPlan).toBe(true);
  expect(() => parseCli(["plan","--allow-once","--","run 0123456789ab"])).toThrow();
  for (const command of ["merge","merge --bad","merge abc --confirm"]) expect(() => parseCli(command.split(" "))).toThrow();
});
it.each(["现在先停止修改，定位 bug","暂停修改，报告原因","stop editing and fix nothing"])("routes %s read-only", text => {
  expect(routeAuto(text).mode).toBe("readonly");
});
