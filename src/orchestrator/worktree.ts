import type { IntegrationResult } from "./team-checks.js";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentId } from "../types.js";

export interface WorktreeLease {
  id: string;
  agent: AgentId;
  branchName: string;
  path: string;
  /** Commit the worktree was branched from; diffs are taken against it. */
  baseSha: string;
}

export interface FinalizedLease {
  lease: WorktreeLease;
  tip?: string;
  /** The branch holds commits beyond baseSha (agent edits are preserved there). */
  hasChanges: boolean;
  /** `git diff --stat` plus a (possibly truncated) patch against baseSha. */
  diff: string;
  /** Set when the work could not be committed; the worktree is then left on disk. */
  error?: string;
}

/**
 * Restrict an arbitrary (possibly model-generated) id to characters that are safe
 * in a git branch name and a single path segment: no `/`, `..`, spaces or control chars.
 */
export function sanitizeRefSegment(raw: string, fallback = "task", maxLen = 40): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, maxLen)
    .replace(/[-_]+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

const FALLBACK_IDENTITY = ["-c", "user.name=xagent", "-c", "user.email=xagent@localhost"];

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      ok: res.status === 0,
      stdout: (res.stdout || "").trim(),
      stderr: (res.stderr || "").trim(),
    };
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

export function detectGitBranch(cwd: string): string | undefined {
  const res = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (res.ok && res.stdout) return res.stdout;
  return undefined;
}

export function hasCommittedHead(cwd: string): boolean {
  return runGit(cwd, ["rev-parse", "--verify", "HEAD"]).ok;
}

export function collectGitDiffSummary(cwd: string): string {
  const status = runGit(cwd, ["status", "--short"]);
  const diffStat = runGit(cwd, ["diff", "--stat", "HEAD"]);
  const parts: string[] = [];
  if (status.ok && status.stdout) {
    parts.push(`Git Status:\n${status.stdout}`);
  }
  if (diffStat.ok && diffStat.stdout) {
    parts.push(`Git Diff Stat:\n${diffStat.stdout}`);
  }
  return parts.join("\n\n") || "（未检测到 Git 文件变更）";
}

export class WorktreeManager {
  private readonly rootCwd: string;
  private readonly baseDir: string;

  constructor(rootCwd: string) {
    this.rootCwd = resolve(rootCwd);
    this.baseDir = join(this.rootCwd, ".xagent", "worktrees");
  }

  public canUseWorktrees(): boolean {
    return hasCommittedHead(this.rootCwd);
  }

  /** Reattach a saved branch or reuse its still-dirty checkout after a hard exit. */
  public restoreLease(id: string, agent: AgentId, baseSha: string, tip = baseSha): WorktreeLease {
    const path = join(this.baseDir, id);
    const branchName = "xagent/" + id;
    const fail = () => new Error(`无法安全恢复 ${branchName}，请核查分支及目录 ${path}。未切换到当前工作区。`);
    if (!/^[A-Za-z0-9_-]+$/.test(id) ||
        !runGit(this.rootCwd, ["merge-base", "--is-ancestor", tip, "refs/heads/" + branchName]).ok) throw fail();
    mkdirSync(this.baseDir, { recursive: true });
    if (realpathSync(this.baseDir) !== join(realpathSync(this.rootCwd), ".xagent", "worktrees")) throw fail();
    if (!existsSync(path) && !runGit(this.rootCwd, ["worktree", "add", path, branchName]).ok) throw fail();
    const common = (dir: string) => runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout;
    const gitDir = common(this.rootCwd);
    if (!gitDir || realpathSync(path) !== join(realpathSync(this.baseDir), id) ||
        !existsSync(join(path, ".git")) || common(path) !== gitDir || detectGitBranch(path) !== branchName) throw fail();
    return { id, path, branchName, baseSha, agent };
  }

  /** Rehearse the exact merge order printed at handoff, starting from the planning baseline. */
  public async integrate(
    changes: FinalizedLease[],
    check: (cwd: string) => Promise<IntegrationResult>,
    signal?: AbortSignal
  ): Promise<IntegrationResult> {
    if (changes.some((fin) => fin.error)) return { ok: false, message: "提交失败，无法验证完整改动。" };
    const branches = changes.filter((fin) => fin.hasChanges).map((fin) => fin.lease);
    if (!branches.length) return { ok: true, message: "" };
    const first = branches[0];
    const temp = this.createLease("integration", first.agent, first.baseSha);
    if (!temp) return { ok: false, message: "无法创建临时集成工作区，未完成验证。" };
    try {
      for (const branch of branches) {
        if (signal?.aborted) return { ok: false, message: "已取消试合并。" };
        const merge = runGit(temp.path, [
          ...FALLBACK_IDENTITY, "merge", "--no-edit", "--no-gpg-sign", branch.branchName,
        ]);
        if (!merge.ok) {
          const files = runGit(temp.path, ["diff", "--name-only", "--diff-filter=U"]).stdout;
          const detail = files ? "冲突文件：\n" + files : merge.stderr || merge.stdout;
          return { ok: false, message: `试合并失败（${branch.branchName}）\n${detail.slice(0, 1800)}` };
        }
      }
      const result = await check(temp.path);
      return { ok: result.ok, message: `试合并成功（基线 ${first.baseSha.slice(0, 8)}，${branches.length} 个分支）。${result.message}` };
    } finally {
      this.removeLease(temp, true, true);
    }
  }

  public createLease(taskId: string, agent: AgentId, baseSha?: string): WorktreeLease | undefined {
    if (!baseSha) {
      const base = runGit(this.rootCwd, ["rev-parse", "--verify", "HEAD"]);
      if (!base.ok || !base.stdout) return undefined;
      baseSha = base.stdout;
    }

    mkdirSync(this.baseDir, { recursive: true });
    this.excludeFromMainRepo();

    const safeId = `${sanitizeRefSegment(taskId)}-${agent}-${randomBytes(6).toString("hex")}`;
    const branchName = `xagent/${safeId}`;
    const wtPath = join(this.baseDir, safeId);

    const res = runGit(this.rootCwd, ["worktree", "add", "-b", branchName, wtPath, baseSha]);
    if (!res.ok) {
      return undefined;
    }

    return {
      id: safeId,
      agent,
      branchName,
      path: wtPath,
      baseSha,
    };
  }

  /**
   * Commit whatever the agent left in the worktree onto its branch and collect the diff
   * against the base commit, so the work survives removal of the worktree directory.
   */
  public finalizeLease(lease: WorktreeLease, commitMessage: string, maxDiffChars = 6000): FinalizedLease {
    if (detectGitBranch(lease.path) !== lease.branchName) {
      return { lease, hasChanges: false, diff: "", error: "工作区分支已变化，保留现场供核查" };
    }
    const status = runGit(lease.path, ["status", "--porcelain"]);
    if (!status.ok) {
      return { lease, hasChanges: false, diff: "", error: status.stderr || "git status 失败" };
    }

    if (status.stdout.length > 0) {
      const add = runGit(lease.path, ["add", "-A"]);
      if (!add.ok) {
        return { lease, hasChanges: false, diff: "", error: add.stderr || "git add 失败" };
      }
      let commit = runGit(lease.path, ["commit", "-m", commitMessage]);
      if (!commit.ok && /user\.(name|email)|tell me who you are/i.test(commit.stderr)) {
        // Only fall back to a placeholder identity when the user has none configured.
        commit = runGit(lease.path, [...FALLBACK_IDENTITY, "commit", "-m", commitMessage]);
      }
      if (!commit.ok) {
        return {
          lease,
          hasChanges: false,
          diff: "",
          error: commit.stderr || commit.stdout || "git commit 失败",
        };
      }
    }

    const tip = runGit(lease.path, ["rev-parse", "--verify", "HEAD"]);
    if (!tip.ok) return { lease, hasChanges: false, diff: "", error: "无法读取分支提交" };
    if (tip.stdout === lease.baseSha) {
      return { lease, hasChanges: false, diff: "" };
    }
    if (!runGit(lease.path, ["merge-base", "--is-ancestor", lease.baseSha, tip.stdout]).ok) {
      return { lease, hasChanges: false, diff: "", error: "无法确认分支基线，保留工作区" };
    }
    // Explicit revision arguments keep Git from probing a long SHA..SHA as a Windows path.
    const stat = runGit(lease.path, ["diff", "--stat", lease.baseSha, tip.stdout, "--"]);
    const patch = runGit(lease.path, ["diff", lease.baseSha, tip.stdout, "--"]);
    let patchText = patch.ok ? patch.stdout : "";
    if (patchText.length > maxDiffChars) {
      patchText = `${patchText.slice(0, maxDiffChars)}\n...(diff 过长已截断，完整内容请查看分支 ${lease.branchName})`;
    }
    return {
      lease,
      tip: tip.stdout,
      hasChanges: true,
      diff: [stat.ok ? stat.stdout : "", patchText].filter(Boolean).join("\n\n"),
    };
  }

  /** Keep `.xagent/` (worktrees, logs) out of the user's own `git status` / `git add -A`. */
  private excludeFromMainRepo(): void {
    const gitDir = runGit(this.rootCwd, ["rev-parse", "--git-common-dir"]);
    if (!gitDir.ok || !gitDir.stdout) return;
    const infoDir = join(resolve(this.rootCwd, gitDir.stdout), "info");
    const excludeFile = join(infoDir, "exclude");
    try {
      const current = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
      if (/^\/?\.xagent\/?\s*$/m.test(current)) return;
      mkdirSync(infoDir, { recursive: true });
      const sep = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      appendFileSync(excludeFile, `${sep}/.xagent/\n`, "utf8");
    } catch {
      // best effort only
    }
  }

  public removeLease(lease: WorktreeLease, deleteBranch = false, disposable = false): boolean {
    // Only the temporary integration tree may contain intentional merge conflicts.
    // Respect Git locks and late edits. Never prune unrelated worktrees or delete a path behind Git's back.
    if (!/^[A-Za-z0-9_-]+$/.test(lease.id) || lease.path !== join(this.baseDir, lease.id) ||
        lease.branchName !== "xagent/" + lease.id) return false;
    const args = ["worktree", "remove", ...(disposable ? ["--force"] : []), lease.path];
    if (!runGit(this.rootCwd, args).ok) return false;
    if (deleteBranch) return runGit(this.rootCwd, ["branch", disposable ? "-D" : "-d", lease.branchName]).ok;
    return true;
  }
}
