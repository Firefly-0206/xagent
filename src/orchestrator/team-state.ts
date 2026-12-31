import { acquireTaskLock, alive } from "../project-lock.js";
import { randomBytes } from "node:crypto";
import { savePrivate } from "../project-access.js";
import { stateDirectory } from "../project-state.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { IssueSchema } from "./team-verify.js";
import { attemptSchema, type Attempt } from "./scheduler.js";

const archive = z.array(z.object({ id: z.string(), updated: z.number(), attempts: z.array(attemptSchema).max(100) })).max(100);
const agent = z.enum(["claude", "codex", "agy"]);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const TeamPlanSchema = z.object({
  summary: z.string().optional(),
  subtasks: z.array(z.object({
    id: z.string().default("task"),
    title: z.string(),
    assignee: agent,
    prompt: z.string(),
    dependsOn: z.array(z.string()).max(5).optional(),
    fixIds: z.array(z.string().regex(/^F[1-9]\d*$/)).min(1).optional(),
    filesHint: z.array(z.string()).optional(),
  })).min(1).max(5),
});

const checkpoint = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{12}$/),
  cwd: z.string(),
  task: z.string(),
  updated: z.number(),
  status: z.enum(["running", "paused", "failed", "done"]),
  phase: z.enum(["规划", "开发", "验收", "修复"]),
  pid: z.number().int().positive(),
  isolated: z.boolean(),
  workspaceBranch: z.string().optional(),
  queueId: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  fixBase: commit.optional(),
  verifiedHead: commit.optional(),
  detachedHead: commit.optional(),
  selectedAgents: z.array(agent).min(1).max(3).optional(),
  planner: agent.optional(),
  plan: TeamPlanSchema.optional(),
  branches: z.array(z.object({
    sub: z.string(),
    id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    baseSha: commit,
    tip: commit.optional(),
    inherited: commit.optional(),
    retained: z.boolean().optional(),
    finalized: z.boolean().optional(),
  })),
  replies: z.record(z.string(), z.string()),
  started: z.array(z.string()),
  round: z.number().int().nonnegative(),
  issues: z.array(IssueSchema),
  outstanding: z.array(IssueSchema).optional(),
  earlierIssues: z.array(IssueSchema).optional(),
  reason: z.string().optional(),
  stats: z.object({
    elapsed: z.number(), calls: z.number(), missing: z.number(), input: z.number(), output: z.number(),
  }).optional(),
  attempts: z.array(attemptSchema).optional(),
});
export type TeamState = z.infer<typeof checkpoint>;

/** Per-project journal outside the checkout. Never accept a worktree path from JSON. */
export class TeamStore {
  private readonly dir: string;
  private readonly root: string;

  constructor(cwd: string) {
    this.root = realpathSync.native(cwd);
    this.dir = stateDirectory(this.root, "tasks");
  }

  create(task: string, isolated: boolean): TeamState {
    return {
      version: 1, id: randomBytes(6).toString("hex"), cwd: this.root, task, isolated,
      updated: Date.now(), status: "running", pid: process.pid, phase: "规划",
      branches: [], replies: {}, started: [], round: 0, issues: [],
    };
  }

  save(state: TeamState): void {
    state.updated = Math.max(Date.now(), state.updated + 1);
    const path = join(this.dir, state.id + ".json");
    const temp = path + ".tmp-" + randomBytes(6).toString("hex");
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  }

  private read(id: string): TeamState {
    if (stateDirectory(this.root, "tasks") !== this.dir) throw new Error("项目目录已更换，请重启。");
    const state = checkpoint.parse(JSON.parse(readFileSync(join(this.dir, id + ".json"), "utf8")));
    if (realpathSync.native(state.cwd) !== this.root || state.id !== id) throw new Error("任务与当前项目不匹配");
    state.cwd = this.root;
    if (state.status === "running" && !alive(state.pid, state.updated)) state.status = "paused";
    return state;
  }

  getTask(id: string): TeamState {
    if (!/^[a-f0-9]{12}$/.test(id)) throw new Error("请用 /tasks 查看完整任务 ID。");
    return this.read(id);
  }

  list() {
    const tasks: TeamState[] = [];
    const invalid: string[] = [];
    for (const name of existsSync(this.dir) ? readdirSync(this.dir) : []) {
      if (!/^[a-f0-9]{12}\.json$/.test(name)) continue;
      try { tasks.push(this.read(name.slice(0, -5))); }
      catch { invalid.push(name); }
    }
    return { tasks: tasks.sort((a, b) => b.updated - a.updated), invalid };
  }

  removeCompleted(task: TeamState, removeBranches: () => void): void {
    const release = acquireTaskLock(this.dir, task.id);
    try {
      const current = this.getTask(task.id);
      if (current.status !== "done" || JSON.stringify(current) !== JSON.stringify(task)) {
        throw new Error("任务已变化，请重新预览。");
      }
      if (current.attempts?.length) {
        const releaseArchive = acquireTaskLock(this.dir, "attempts");
        try {
          const saved = this.archived().filter(s => s.id !== current.id);
          saved.push({ id: current.id, updated: current.updated, attempts: current.attempts });
          savePrivate(join(this.dir, "attempts.json"), saved.sort((a, b) => b.updated - a.updated).slice(0, 100));
        } finally { releaseArchive(); }
      }
      removeBranches();
      unlinkSync(join(this.dir, task.id + ".json"));
    } finally { release(); }
  }

  private archived() {
    const file = join(this.dir, "attempts.json");
    if (!existsSync(file)) return [];
    try { return archive.parse(JSON.parse(readFileSync(file, "utf8"))); }
    catch { return []; }
  }

  recentAttempts(): Attempt[] {
    const { tasks } = this.list();
    const live = new Set(tasks.map(t => t.id));
    return [...tasks, ...this.archived().filter(t => !live.has(t.id))]
      .sort((a, b) => b.updated - a.updated).slice(0, 100).flatMap(s => (s.attempts ?? []).slice().reverse());
  }

  describe(id = "", strict = false): string {
    const { tasks, invalid } = this.list();
    const labels = { running: "运行中", paused: "已中断", failed: "未通过", done: "已完成" };
    const lines = tasks.filter(s => !id || s.id === id).map((s) => {
      const count = s.plan?.subtasks.filter(t => Object.hasOwn(s.replies, "exec:" + t.id)).length ?? 0;
      const title = stripVTControlCharacters(s.task).replace(/\s+/g, " ").slice(0, 75);
      const header = `${s.id}  ${labels[s.status]} · ${s.phase} ${count}/${s.plan?.subtasks.length ?? "?"}  ${new Date(s.updated).toLocaleString()}  ${title}`;
      if (!id) return header;
      const details = (s.plan?.subtasks ?? []).map(t => {
        const branch = s.branches.find(b => b.sub === t.id);
        const done = Object.hasOwn(s.replies, "exec:" + t.id);
        return `  ${done ? "✓" : "○"} [${t.assignee}] ${t.title}` + (t.dependsOn?.length ? " ← " + t.dependsOn.join(", ") : "") + (branch ? " · xagent/" + branch.id : "");
      });
      return stripVTControlCharacters([
        header, (s.isolated ? "Worktree 隔离" : "当前目录") + " · 修复轮次 " + s.round,
        ...(s.stats ? [describeStats(s.stats)] : []),
        ...details, ...(s.outstanding ?? []).map(i => "待修 [" + i.subtask + "] " + i.title + " · " + i.file), ...(s.reason ? ["上次停止原因：" + s.reason] : []),
      ].join("\n"));
    });
    if (strict && id && !lines.length) throw Error(invalid.includes(id + ".json") ? "无法读取任务记录。" : "未找到指定任务。");
    if (invalid.length) lines.push("无法读取任务记录：" + invalid.join(", "));
    return lines.join("\n") || (id ? "未找到指定任务。" : "当前项目暂无 /team 任务。");
  }

  claim(action: "resume" | "retry", id: string, allowed: (s:TeamState)=>boolean = ()=>true): TeamState {
    const eligible = (s: TeamState) => s.status === "failed" || (action === "resume" && s.status === "paused");
    const state = id
      ? (/^[a-f0-9]{12}$/.test(id) && existsSync(join(this.dir, id + ".json")) ? this.read(id) : undefined)
      : this.list().tasks.find(t=>eligible(t) && allowed(t));
    if (!state || !eligible(state)) throw new Error("没有符合条件的任务，请用 /tasks 查看状态和完整 ID。");
    if (!allowed(state)) throw Error("队列任务请用 /queue resume 或核查后 /queue retry。");
    return state;
  }

  async run(state: TeamState, fn: () => Promise<boolean>, signal?: AbortSignal, pauseReason?: () => string | undefined, onCreated?: () => void): Promise<boolean> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const release = acquireTaskLock(this.dir, state.id);
    try {
      if (existsSync(join(this.dir, state.id + ".json")) && this.read(state.id).updated !== state.updated) {
        throw new Error("任务已更新，请重新查看 /tasks。");
      }
      state.pid = process.pid;
      state.status = "running";
      state.reason = undefined;
      this.save(state);
      // The task is locked and durable before the plan can point at it. A
      // competing launch that lost the plan CAS must leave no resumable copy.
      if (onCreated) {
        try { onCreated(); }
        catch (error) { unlinkSync(join(this.dir,state.id + ".json")); throw error; }
      }
      let ok = false;
      try {
        ok = await fn();
        return ok;
      } catch (error) {
        state.reason = String(error).slice(0, 300);
        throw error;
      } finally {
        const paused = signal?.aborted ? "已取消" : pauseReason?.();
        state.status = ok ? "done" : paused ? "paused" : "failed";
        if (ok) state.reason = undefined;
        else if (paused) state.reason = paused;
        this.save(state);
      }
    } finally {
      release();
    }
  }
}

export function describeStats(s: NonNullable<TeamState["stats"]>): string {
  const tokens = s.calls > s.missing ? (s.input + s.output) + " tokens（输入 " + s.input + "，输出 " + s.output + "）" : "用量未知";
  return "累计执行 " + (s.elapsed / 1000).toFixed(1) + " 秒 · " + s.calls + " 次调用 · " + tokens +
    (s.missing ? " · " + s.missing + " 次未上报" : "");
}
