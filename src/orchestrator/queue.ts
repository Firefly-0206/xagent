import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { savePrivate } from "../project-access.js";
import { stateDirectory } from "../project-state.js";
import { acquireTaskLock } from "../project-lock.js";
import type { OrchestratorCallbacks, OrchestratorEngine } from "./engine.js";
import { agentId, identity, recordId, Records } from "./records.js";
import { loadPlan } from "./plans.js";
import { TeamStore } from "./team-state.js";
import { runGit } from "./worktree.js";
import { budgetSchema } from "./budget.js";

const id = identity.shape.id;
const count = z.number().int().nonnegative();
const entry = z.object({
  id, task: z.string().min(1), isolated: z.boolean(), after: id.optional(), team: id.optional(),
  delivered: z.union([z.literal("direct"),z.literal("unchanged"),z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)]).optional(),
  draft: z.string().optional(), estimate: count, agents: z.array(agentId),
  status: z.enum(["pending","running","failed","paused","done","skipped"]),
  calls: count, tokens: count, unknown: count, reason: z.string().optional(), until: count.optional(),
});
const schema = identity.extend({
  retired: z.array(id).optional(),
  items: z.array(entry), limits: budgetSchema.pick({calls:true,tokens:true}),
  calls: count, tokens: count, unknown: count,
});
type Queue = z.infer<typeof schema>;
const key = "000000000001";
const usage = "/queue add [--after ID] 任务 · plan 草案ID · move ID 位置 · remove ID · start · pause · resume · retry · skip · budget calls|tokens 数量";
const finished = (i: Queue["items"][number]) => i.status === "done" || i.status === "skipped";

function read(store: Records<Queue>): Queue {
  const {items,invalid} = store.list();
  if (invalid.length || items.some(i => i.id !== key)) throw Error("队列记录异常，未覆盖。");
  return items[0] ?? { id:key, updated:0, items:[], limits:{}, calls:0, tokens:0, unknown:0 };
}

// Also protect v1.7.0 checkpoints, which had no queueId on the team record.
export function queuedTeams(root:string) {
  const q=read(new Records(root,"queues",schema));
  const owners=new Map(q.items.flatMap(i=>i.team ? [[i.team,i.id] as const] : []));
  for (const id of q.retired ?? []) owners.set(id,"retired");
  return owners;
}

function delivery(t:ReturnType<TeamStore["getTask"]>) {
  if (t.status!=="done") return;
  if (!t.isolated) return "direct";
  if (t.verifiedHead) return t.verifiedHead;
  if (t.branches.length && t.branches.every(b=>b.finalized && !b.tip && !b.retained)) return "unchanged";
}

function estimate(q: Queue) {
  const n = q.items.filter(i => !finished(i)).reduce((sum,i) => sum + Math.max(1,i.estimate-i.calls),0);
  const waiting=q.items.find(i=>!finished(i) && i.until && i.until>Date.now());
  return (waiting?.until ? "队列预计恢复 "+new Date(waiting.until).toLocaleString()+" · " : "")+"队列 " + q.calls + "/" + (q.limits.calls || "∞") + " 次 · " + q.tokens + "/" +
    (q.limits.tokens || "∞") + " tokens" + (q.unknown ? " · 未知用量 " + q.unknown + " 次" : "") +
    " · 剩余预计 " + n + " 次（未规划按单步估算，含验收）" +
    (q.limits.calls && q.calls+n > q.limits.calls ? " · 预计超出调用预算" : "");
}
export function queueEstimate(root: string) { return estimate(read(new Records(root,"queues",schema))); }

function editQueue(q: Queue, input: string, root: string, isolated: boolean) {
  const [action,a,b,...rest] = input.split(/\s+/);
  const item = q.items.find(i => i.id === a);
  if (action === "add" || action === "plan") {
    const after = a === "--after" ? b : undefined;
    if (a === "--after" && !q.items.some(i => i.id === after && i.status !== "skipped")) throw Error("前置队列 ID 无效。");
    const body = input.replace(/^\S+\s*/,"").replace(/^--after\s+\S+\s*/,"").trim();
    if (!body || body.startsWith("--")) throw Error(usage);
    const plan = action === "plan" ? loadPlan(root,body) : undefined;
    if (after && (plan?.isolated ?? isolated) && !q.items.find(i=>i.id===after)?.isolated)
      throw Error("直接写入的产物未必进入隔离分支，请先完成并提交前置任务，再添加独立任务。");
    if (plan && q.items.some(i => !finished(i) && i.draft?.startsWith(plan.id+" "))) throw Error("计划已入队。");
    q.items.push({ id:recordId(), task:plan?.task ?? body, after, isolated:plan?.isolated ?? isolated,
      draft:plan && plan.id+" "+plan.updated, agents:plan?.agents ?? [], estimate:plan ? plan.plan.subtasks.length+1 : 3,
      calls:0,tokens:0,unknown:0,status:"pending" });
  } else if (action === "budget" && ["calls","tokens"].includes(a) && /^\d+$/.test(b) && !rest.length) {
    q.limits = schema.shape.limits.parse({...q.limits,[a]:Number(b)});
  } else if (action === "remove" && item && !b && (finished(item) || item.status === "pending")) {
    if (q.items.some(i => i.after === a)) throw Error("仍有依赖项，不能删除。");
    if (item.team && item.status==="skipped") (q.retired ??=[]).push(item.team);
    q.items.splice(q.items.indexOf(item),1);
  } else if (action === "move" && item?.status === "pending" && /^\d+$/.test(b) && +b>=1 && +b<=q.items.length && !rest.length) {
    q.items.splice(q.items.indexOf(item),1);
    q.items.splice(+b-1,0,item);
    if (q.items.some((i,index) => i.after && !q.items.slice(0,index).some(p => p.id === i.after) ||
      i.status === "pending" && q.items.slice(index+1).some(p => ["running","paused","failed"].includes(p.status))))
      throw Error("不能越过依赖或中断的任务。");
  } else if (action === "skip" && !a) {
    const first = q.items.find(i => !finished(i));
    if (!first || first.status === "running" || q.items.some(i => i.after === first.id)) throw Error("无可跳过的任务，或存在依赖。");
    first.status = "skipped";
  } else throw Error(usage);
}

export async function queueCommand(root: string, engine: OrchestratorEngine, text: string,
  cb?: OrchestratorCallbacks & {onQueueProgress?:(summary:string)=>void}, signal?: AbortSignal) {
  const dir = stateDirectory(root,"queues");
  const store = new Records(root,"queues",schema);
  const pause = join(dir,"pause");
  const command = text.trim();
  const display = (q: Queue, ok = true) => ({ok,content:[
    estimate(q) + (existsSync(pause) ? " · 已请求暂停" : ""),
    ...q.items.map((i,n) => (n+1)+". "+i.id+" "+i.status+" "+(i.agents.join("+") || "待分配")+
      " · "+i.calls+" 次 / "+i.tokens+" tokens · "+(i.isolated?"隔离":"直接写入")+" · "+i.task.slice(0,90)+
      (i.after?" ← "+i.after:"")+(i.team?" · /tasks "+i.team:"")+(i.reason?" · "+i.reason:"")),
    usage,
  ].join("\n")});
  if (!command || command === "list") return display(read(store));
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (command === "pause") { savePrivate(pause,{}); return display(read(store)); }
  const launch=["start","resume","retry"].includes(command);
  let release:()=>void;
  try { release=acquireTaskLock(dir,"000000000002"); }
  catch (e) { if (launch) engine.endTemporaryGrant(); throw e; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort",abort);
  const timer = setInterval(() => { if (existsSync(pause)) abort(); },250);
  try {
    const q = read(store);
    const save = () => {
      q.updated = store.save(q).updated;
      const current=q.items.find(i=>i.status==="running");
      if (current) cb?.onQueueProgress?.([
        "队列 "+(q.items.indexOf(current)+1)+"/"+q.items.length,
        current.agents.join("+") || "待分配",
        "待执行 "+q.items.filter(i=>i.status==="pending").length,
        "已完成 "+q.items.filter(i=>i.status==="done").length,
        q.calls+"/"+(q.limits.calls||"∞")+" 次",
        q.tokens+"/"+(q.limits.tokens||"∞")+" tokens",
      ].join(" · "));
    };
    if (!launch) {
      editQueue(q,command,root,engine.getUseWorktree());
      save();
      return display(q);
    }
    if (existsSync(pause)) {
      if (command === "start") throw Error("请用 /queue resume 继续。");
      unlinkSync(pause);
    }
    const tasks = new TeamStore(root);
    let retry = command === "retry";
    for (const i of q.items) {
      if (finished(i)) continue;
      const previous = i.team ? tasks.getTask(i.team) : undefined;
      if (previous?.status === "done") { i.delivered=delivery(previous); i.status="done"; i.reason=undefined; save(); retry=false; continue; }
      if (previous?.status === "running") throw Error("关联任务仍在运行。");
      const stop = (reason:string, failed=false) => {
        i.status=failed?"failed":"paused"; i.reason=reason; save(); return display(q,false);
      };
      if (previous?.started.some(k => !Object.hasOwn(previous.replies,k)) && !retry)
        return stop("写入结果未知，请先核查 /tasks "+i.team+"，确认补做用 /queue retry，放弃用 /queue skip。",true);
      if (i.status === "failed" && !retry) return display(q,false);
      if (retry && i.status==="pending") throw Error("没有中断的任务，请用 /queue start。");
      if (signal?.aborted || controller.signal.aborted || existsSync(pause)) return stop("已暂停。");
      if (i.after) {
        const dep = q.items.find(p => p.id === i.after);
        if (dep?.status !== "done" || !dep.team) return stop("前置任务尚未完成。");
        const target=dep.delivered ?? delivery(tasks.getTask(dep.team));
        if (target==="direct" && i.isolated)
          return stop("隔离任务无法确认直接写入的前置产物，请先提交并重新入队。");
        if (!target || target!=="direct" && target!=="unchanged" &&
            !runGit(root,["--no-replace-objects","merge-base","--is-ancestor",target,"HEAD"]).ok)
          return stop("请先核对并合并前置任务 /merge "+dep.team+" --preview");
      }
      if (engine.getMode() !== "write" || engine.getUseWorktree() !== i.isolated)
        return stop("请检查写入授权并恢复 /worktree "+(i.isolated?"on":"off"));
      const canStart = (reserve:number) => (!q.limits.calls || q.calls+reserve < q.limits.calls) &&
        (!q.limits.tokens || q.tokens < q.limits.tokens);
      if (!canStart(previous ? 0 : i.estimate-1)) return stop("队列预算不足，请调整 /queue budget。");
      if (i.until && i.until>Date.now()) return stop("额度预计恢复 "+new Date(i.until).toLocaleString()+"，之后 /queue resume");
      i.status="running"; i.reason=undefined; i.until=undefined; save();
      cb?.onSystemNote?.(display(q).content,"queue");
      try {
        const ok = await engine.budget.batch.run({
          entryId:i.id,
          paused() { if (existsSync(pause)) abort(); return controller.signal.aborted; },
          limited: !!(q.limits.calls || q.limits.tokens), canStart,
          begin(agent) {
            if (!i.agents.includes(agent)) i.agents.push(agent);
            i.calls++; q.calls++; i.unknown++; q.unknown++; save();
          },
          finish(r) {
            if (r?.usage && !r.usage.tokensUnknown) {
              const n=r.usage.inputTokens+r.usage.outputTokens;
              i.tokens+=n; q.tokens+=n; i.unknown--; q.unknown--; save();
            }
          },
        }, () => engine.runTeamWorkflow(i.task,{...cb,onTeamEvent(event) {
          if (event.type==="start") { i.team=event.id; save(); }
          if (event.type==="plan") { i.estimate=i.calls+event.tasks.length+1; save(); }
          cb?.onTeamEvent?.(event);
        }},controller.signal,i.team?{action:"resume",id:i.team}:undefined,i.team?undefined:i.draft));
        if (!ok) {
          const blocks=engine.getQuotaBlocks();
          const reason=i.team && tasks.getTask(i.team).reason;
          if (blocks.length && (reason?.includes("额度") || blocks.some(b=>i.agents.includes(b.agent)))) {
            const involved=blocks.filter(b=>i.agents.includes(b.agent));
            i.until=Math.min(...(involved.length ? involved : blocks).map(b=>b.until.getTime()));
            return stop("额度预计恢复 "+new Date(i.until).toLocaleString()+"，之后 /queue resume");
          }
          if (reason?.includes("额度") || controller.signal.aborted || engine.budget.lastBlocked) return stop(reason || "已暂停，请检查预算。");
          return stop((reason || "未完成")+" · /queue retry 或 /queue skip",true);
        }
        i.delivered=delivery(tasks.getTask(i.team!));
        i.status="done"; save(); retry=false;
      } catch (err) { return stop(String(err),true); }
    }
    return display(q);
  } finally { if (launch) engine.endTemporaryGrant(); clearInterval(timer); signal?.removeEventListener("abort",abort); release(); }
}
