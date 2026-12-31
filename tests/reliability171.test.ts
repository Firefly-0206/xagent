import "./task-env.js";
import { it, expect } from "vitest";
import { parseCodexJsonLine, createCodexParserState } from "../src/providers/codex.js";
import { claudeUsage, formatUsage } from "../src/providers/usage.js";
import { TaskBudget } from "../src/orchestrator/budget.js";
import { hasFixEvidence, parseTeamVerdict } from "../src/orchestrator/team-verify.js";
import { parseAgyModels } from "../src/model-discovery.js";
import { MODEL_CATALOG,resolveAgyCliModelFlag } from "../src/models.js";

it.each(["completed","declined"])("records orphan MCP completion %s",status=>{
  const st=createCodexParserState();
  parseCodexJsonLine(JSON.stringify({type:"item.completed",item:{id:"x",type:"mcp_tool_call",tool:"update_document",status}}),st);
  expect(st.toolCalls).toHaveLength(1);
  expect(st.permissionDenials.length).toBe(status==="declined"?1:0);
  if (status==="declined") expect(st.toolCalls[0].isError).toBe(true);
});
it("tracks incomplete file changes without double counting completion",()=>{
  const st=createCodexParserState();
  for (const type of ["item.started","item.completed"]) {
    parseCodexJsonLine(JSON.stringify({type,item:{id:"x",type:"file_change"}}),st);
    expect(st.toolCalls).toHaveLength(1);
  }
});
it("keeps cost-only Claude usage unknown in the budget",async()=>{
  const usage=claudeUsage({total_cost_usd:0.12})!;
  expect(formatUsage(usage)).toContain("$0.12");
  expect(formatUsage(usage)).toContain("未知");
  const b=new TaskBudget({tokens:10});
  await b.run(()=>b.dispatch("claude",{mode:"readonly",cwd:".",prompt:"x"},async()=>({
    ok:true,agent:"claude",text:"",thinking:"",durationMs:1,toolCalls:[],usage})));
  expect(b.label()).toContain("1 次用量未知");
});
it("does not promote Carbon's default after discovery or ingest column headers",()=>{
  const list=parseAgyModels("MODEL_ID\tNAME\ngemini-4-carbon-high\tCarbon\ngemini-4-carbon-medium\tCarbon");
  expect(list).toHaveLength(1);
  const model=MODEL_CATALOG.agy.find(p=>p.id==="gemini-4-carbon")!;
  const saved=model.levels;
  try {
    model.levels=list[0].levels;
    expect(resolveAgyCliModelFlag(model.id,undefined).modelArg).toBe("gemini-4-carbon-medium");
  } finally { model.levels=saved; }
});
it("requires attributable evidence for all findings, even grouped ones",()=>{
  const ids=["F1","F2","F3","F4","F5","F6"];
  expect(hasFixEvidence("[F1][F3][F5]",ids)).toBe(false);
  expect(hasFixEvidence("[F1] [F2] checked",ids.slice(0,2))).toBe(false);
  expect(hasFixEvidence(ids.map(id=>"["+id+"] 验证通过").join("\n"),ids)).toBe(true);
  const issue={subtask:"F2",title:"removed",severity:"must_fix",file:"a",detail:"x",fix:"x"};
  expect(parseTeamVerdict({summary:"ok",issues:[issue]},[{id:"F1",assignee:"codex",title:"one",prompt:"x"}],true)).toBeUndefined();
});
