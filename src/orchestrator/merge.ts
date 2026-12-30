import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectAccess } from "../project-access.js";
import { acquireProjectLock, acquireTaskLock } from "../project-lock.js";
import { stateDirectory } from "../project-state.js";
import { TeamStore } from "./team-state.js";
import { runGit } from "./worktree.js";

/** Fast-forward to the exact integration commit, never merge branch names anew. */
export function mergeTeam(access: ProjectAccess, args: string[], writable: boolean): string {
  const [id, option, confirm] = args;
  if (!/^[a-f0-9]{12}$/.test(id) || !(args.length === 1 || args.length === 2 && option === "--preview" ||
      args.length === 3 && option === "--confirm" && /^[a-f0-9]{12}$/.test(confirm)))
    throw Error("用法 /merge <任务ID> [--preview | --confirm 确认码]");
  if (!access.trusted) throw Error("合并前请先持久信任此项目。");
  if (confirm && !writable) throw Error("确认合并需要 WRITE 模式。");
  const root = access.root;
  const git = (...args: string[]) => {
    const r = runGit(root, ["--no-replace-objects", ...args], true);
    if (!r.ok) throw Error("无法安全交付，请检查提交与分支，必要时重新验收。\n" + r.stderr);
    return r.stdout.trimEnd();
  };
  const unlock = confirm ? acquireProjectLock(access.lockDir, "write.lock") : undefined;
  try {
    const release = acquireTaskLock(stateDirectory(root, "tasks"), id);
    try {
      const task = new TeamStore(root).getTask(id);
      const target = task.verifiedHead;
      const tips = task.branches.filter(b => b.tip);
      if (!task.isolated || task.status !== "done" || !target || !tips.length ||
          !task.workspaceBranch || task.workspaceBranch === "HEAD" || task.branches.some(b => !b.finalized))
        throw Error("仅支持已通过验收、有提交且保存了试合并结果的隔离任务。");
      const base = tips[0].baseSha;
      if (git("rev-parse", "--show-prefix") || git("symbolic-ref", "HEAD") !== "refs/heads/" + task.workspaceBranch ||
          git("rev-parse", "HEAD") !== base || task.branches.some(b => b.baseSha !== base))
        throw Error("原分支或基线已变化，请切回原分支或重新执行任务并验收。");
      const gitDir = git("rev-parse", "--absolute-git-dir");
      if (["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge","rebase-apply","sequencer","BISECT_LOG","index.lock"]
        .some(name => existsSync(resolve(gitDir, name)))) throw Error("请先完成正在进行的 Git 操作。");
      if (git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none") ||
          git("ls-files", "-v", "-z").split("\0").some(e => /^[a-zS] /.test(e)))
        throw Error("工作区有未提交文件或隐藏索引标记，已停止合并。");
      git("merge-base", "--is-ancestor", base, target);
      const names = (raw: string) => raw.split("\0").filter(Boolean).map(p => p.normalize("NFC").toLowerCase());
      const changed = names(git("diff","--name-only","--no-renames","-z",base,target,"--"));
      const ignored = names(git("ls-files","--others","--ignored","--exclude-standard","-z"));
      const paths = new Set(changed);
      const ancestors = new Set(changed.flatMap(p => p.split("/").slice(1).map((_,i) => p.split("/").slice(0,i+1).join("/"))));
      if (ignored.some(p => ancestors.has(p) || p.split("/").some((_,i) => paths.has(p.split("/").slice(0,i+1).join("/")))))
        throw Error("合并可能覆盖被忽略的文件，已停止。");
      const refs = new Map(git("for-each-ref","--format=%(refname) %(objectname)","refs/heads/xagent/")
        .split("\n").map(line => line.split(" ") as [string,string]));
      for (const b of task.branches) {
        if (b.tip) continue;
        const ref = refs.get("refs/heads/xagent/" + b.id);
        if ((ref || b.retained) && ref !== base) throw Error("原无改动任务分支已变化，需重新验收。");
      }
      for (const b of tips) {
        if (git("rev-parse", "--verify", "refs/heads/xagent/" + b.id) !== b.tip)
          throw Error("任务分支已变化，需重新验收。");
        git("merge-base", "--is-ancestor", b.tip!, target);
      }
      const code = createHash("sha256").update(JSON.stringify([root,id,task.workspaceBranch,base,tips,target])).digest("hex").slice(0,12);
      const backup = "refs/xagent/backups/" + id + "-" + code;
      if (!confirm) return [
        task.workspaceBranch + " · " + base + " → " + target,
        git("diff", "--no-ext-diff", "--no-textconv", "--stat", "--patch", base, target, "--"),
        "合并前将保留 " + backup, "/merge " + id + " --confirm " + code,
      ].join("\n");
      if (confirm !== code || !access.trusted || git("rev-parse", "HEAD") !== base)
        throw Error("确认码无效或项目已变化，请重新预览。");
      // An existing backup must never be overwritten, even on a retry.
      if (runGit(root, ["rev-parse","--verify",backup]).stdout !== base)
        git("update-ref", backup, base, "0".repeat(base.length));
      git("-c","merge.autoStash=false","merge","--ff-only","--no-overwrite-ignore","--no-autostash","--no-squash",target);
      if (git("rev-parse","HEAD") !== target) throw Error("交付结果异常，请核查 " + backup);
      return "已合并 " + target + "\n原提交保存在 " + backup + "，可用 git branch recover-" + id + " " + backup + " 查看。";
    } finally { release(); }
  } finally { unlock?.(); }
}
