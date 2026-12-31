import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Each command runs in a separate process, against the installed package.
export function checkQueueRecovery(temp, cli) {
  const home=join(temp,"recovery");
  const cwd=join(home,"project");
  mkdirSync(cwd,{recursive:true});
  mkdirSync(join(home,".xagent"));
  const env={...process.env,HOME:home,USERPROFILE:home};
  for (const key of Object.keys(env)) if (key.startsWith("XAGENT_")) delete env[key];
  const git=(...args)=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.com",...args],{cwd,env});
  git("init","-q");
  const sample=join(cwd,"app.ts");
  writeFileSync(sample,"initial\n".repeat(50));
  git("add","app.ts");
  git("commit","-qm","init");
  const fixture=join(home,"fixture.cjs");
  writeFileSync(fixture,`#!/usr/bin/env node
const fs=require("node:fs");
if(process.argv.includes("--version")) {console.log("3.0.0");process.exit(0);}
fs.readFileSync(0);
const i=process.argv.indexOf("--json-schema");
const props=i<0 ? {} : JSON.parse(process.argv[i+1]).properties;
const reply={type:"result",result:"ok",usage:{input_tokens:12,output_tokens:3}};
if(props.subtasks) reply.structured_output={summary:"plan",subtasks:[{id:"s",title:"add",assignee:"claude",prompt:"add",filesHint:["app.ts"],dependsOn:[]}]};
else if(props.issues) reply.structured_output={summary:"verified",issues:[],notes:""};
else if(props.findings) reply.structured_output={summary:"review",findings:[1,41].map(line=>({
  file:"app.ts",line,title:"same",severity:line===1?"HIGH":"LOW",detail:"line "+line,suggestion:"check"
}))};
else {
  const first=!fs.readFileSync("app.ts","utf8").includes("change");
  fs.appendFileSync("app.ts","change\\n");
  if(first) Object.assign(reply,{is_error:true,result:"interrupted after write"});
}
console.log(JSON.stringify(reply));
`,{mode:0o755});
  const shim=join(home,"fixture.cmd");
  if (process.platform==="win32") writeFileSync(shim,'"node" "%~dp0fixture.cjs" %*');
  writeFileSync(join(home,".xagent","config.json"),JSON.stringify({
    defaultAgent:"claude",enabledAgents:["claude"],defaultMode:"write",enableSubagents:false,
    useWorktreeForTeam:false,smartScheduling:false,binaries:{claude:process.platform==="win32"?shim:fixture},
  }));
  const run=(status,...args)=>{
    const r=spawnSync(process.execPath,[cli,...args],{env,cwd,windowsHide:true,encoding:"utf8",input:"",timeout:30000});
    assert.equal(r.status,status,args.join(" ")+" "+(r.error?.message || r.stderr+r.stdout));
    return r.stdout+r.stderr;
  };
  run(0,"trust","allow");
  run(0,"queue","budget","calls","3");
  run(0,"queue","add","append");
  run(1,"queue","start");
  assert.match(run(1,"queue","resume"),/写入结果未知/);
  run(1,"resume");
  run(1,"queue","retry");
  assert.match(run(0,"queue","list"),/2\/3 次 · 30\/∞ tokens/);
  assert.equal(readFileSync(sample,"utf8").match(/change/g)?.length,1);
  run(0,"queue","budget","calls","4");
  run(0,"queue","retry");
  assert.match(run(0,"queue","list"),/4\/4 次 · 60\/∞ tokens/);
  run(0,"review","--changed");
  const history=run(0,"review","--history");
  assert.match(history,/HIGH/);
  assert.match(history,/LOW/);
  console.log("Installed CLI: interrupted write, retry accounting and review history passed");
}
