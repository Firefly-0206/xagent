import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { ProjectAccess } from "../project-access.js";
import { TeamStore, type TeamState } from "./team-state.js";
import { queuedTeams } from "./queue.js";
import { runGit } from "./worktree.js";

type Branch = TeamState["branches"][number];

function inventory(root: string) {
  const git = (...args: string[]) => {
    const result = runGit(root, ["--no-replace-objects", ...args]);
    if (!result.ok) throw new Error("无法确认 Git 分支状态，已保留任务。");
    return result.stdout;
  };
  if (git("rev-parse", "--show-prefix")) throw new Error("请从仓库根目录清理隔离任务。");
  const head = git("rev-parse", "--verify", "HEAD");
  const refs = new Map<string, string>();
  for (const row of git("for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/heads/xagent/").split("\n")) {
    const [ref, hash, sym] = row.split(" ");
    if (ref) refs.set(ref, sym ? "symbolic" : hash);
  }
  const merged = new Set(git("for-each-ref", "--merged=" + head, "--format=%(refname)", "refs/heads/xagent/").split("\n"));
  const checkedOut = new Set(git("worktree", "list", "--porcelain", "-z").split("\0"));
  return (b: Branch) => {
    if (!/-(claude|codex|agy)-[a-f0-9]{12}$/.test(b.id)) return "keep";
    const ref = "refs/heads/xagent/" + b.id;
    if (checkedOut.has("branch " + ref) ||
        lstatSync(join(root, ".xagent", "worktrees", b.id), { throwIfNoEntry: false })) return "keep";
    if (!refs.has(ref)) {
      // A deleted branch may still be reachable only through its task record.
      return !b.tip || runGit(root, ["--no-replace-objects", "merge-base", "--is-ancestor", b.tip, head]).ok
        ? "absent" : "keep";
    }
    return merged.has(ref) && refs.get(ref) === (b.tip ?? b.baseSha) ? "delete" : "keep";
  };
}

export function cleanTeam(access: ProjectAccess, writable: boolean, confirm = ""): string {
  const store = new TeamStore(access.root);
  const { tasks, invalid } = store.list();
  const owners = new Map<string, number>();
  for (const task of tasks) for (const b of task.branches) owners.set(b.id, (owners.get(b.id) ?? 0) + 1);
  let inspect: ReturnType<typeof inventory> | undefined;
  const queued=queuedTeams(access.root);
  const plan = [];
  for (const task of tasks) {
    if (task.status !== "done" || queued.has(task.id) && !task.queueId) continue;
    const branches = task.branches.map(b => owners.get(b.id) !== 1 || !task.isolated || invalid.length
      ? "keep" : (inspect ??= inventory(access.root))(b));
    if (!branches.includes("keep")) plan.push({ task, remove: task.branches.filter((_, i) => branches[i] === "delete") });
  }
  const kept = tasks.length + invalid.length - plan.length;
  if (!plan.length) {
    if (confirm) throw new Error("清理范围已变化，请重新预览。");
    return `没有可安全清理的已完成任务，保留 ${kept} 条记录。`;
  }
  const token = createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 12);
  if (!confirm) return [
    `将删除 ${plan.length} 条已完成任务记录及下列已合并分支，保留 ${kept} 条记录。不会删除工作树。`,
    ...plan.map(({ task, remove }) => [task.id, ...remove.map(b => "xagent/" + b.id)].join("  ")),
    `确认请执行 /team clean --confirm ${token} 或 xagent team clean --confirm ${token}`,
  ].join("\n");
  if (confirm !== token) throw new Error("清理码不匹配或范围已变化，请重新预览。");
  if (!writable || !access.canWrite) throw new Error("清理需要 WRITE 模式和项目授权。");
  access.consumeWrite();
  let count = 0;
  for (const { task, remove } of plan) {
    store.removeCompleted(task, () => {
      const check = task.branches.length ? inventory(access.root) : undefined;
      for (const b of task.branches) {
        if (check?.(b) !== (remove.includes(b) ? "delete" : "absent")) throw new Error("分支状态变化，请重新预览。");
      }
      if (task.verifiedHead) {
        const ref="refs/xagent/verified/"+task.id;
        if (runGit(access.root,["show-ref","--verify","--quiet",ref]).ok &&
            !runGit(access.root,["update-ref","--no-deref","-d",ref,task.verifiedHead]).ok)
          throw Error("验收引用变化，请重新检查。");
      }
      for (const b of remove) {
        const ref = "refs/heads/xagent/" + b.id;
        if (!runGit(access.root, ["update-ref", "--no-deref", "-d", ref, b.tip ?? b.baseSha]).ok) {
          throw new Error("无法删除 " + ref + "，已停止清理，请重新预览。");
        }
        count++;
      }
    });
  }
  return `已清理 ${plan.length} 条任务记录、${count} 个分支，保留 ${kept} 条记录。`;
}
