import { buildDirectories, modulesIdentity, type IntegrationResult } from "./team-checks.js";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, rmdirSync, appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentId } from "../types.js";

export interface WorktreeLease {
  reused?: boolean;
  id: string;
  agent: AgentId;
  branchName: string;
  path: string;
  /** Commit the worktree was branched from; diffs are taken against it. */
  baseSha: string;
  /** Upstream tree already present before this step, separate from the common merge base. */
  inherited?: string;
}

export interface FinalizedLease {
  lease: WorktreeLease;
  tip?: string;
  incomplete?: boolean;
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

// A Windows drive can contain a real dev\\null directory. Never resolve hooks there.
let emptyHooks: string | undefined;
function hooksPath(): string {
  if (process.platform !== "win32") return "/dev/null";
  if (!emptyHooks) {
    const dir = mkdtempSync(join(tmpdir(), "xagent-hooks-"));
    process.once("exit", () => { try { rmdirSync(dir); } catch { /* never remove unexpected contents */ } });
    emptyHooks = dir;
  }
  return emptyHooks;
}

export function runGit(cwd: string, args: string[], patch = false, preserveBom = false): { ok: boolean; stdout: string; stderr: string } {
  try {
    const res = spawnSync("git", ["-c", "core.hooksPath=" + hooksPath(), ...args], {
      cwd,
      encoding: "buffer",
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      ok: !res.error && res.status === 0,
      stdout: patch ? new TextDecoder("utf-8", { fatal: true, ignoreBOM:preserveBom }).decode(res.stdout ?? undefined)
        : (res.stdout?.toString("utf8") ?? "").trim(),
      stderr: res.error?.message || res.stderr?.toString("utf8").trim() ||
        (res.status === 0 ? "" : "git " + (res.signal ?? "exit " + res.status)),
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
  const ref = runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
  if (ref.ok && ref.stdout.startsWith("refs/heads/")) return ref.stdout.slice("refs/heads/".length);
  const res = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (res.ok && res.stdout) return res.stdout;
  const unborn = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return unborn.ok && unborn.stdout || undefined;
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

  public hasLocalChanges(): boolean {
    const status = runGit(this.rootCwd, ["status", "--porcelain", "--untracked-files=normal"]);
    return status.ok && !!status.stdout;
  }

  public isSubdirectory(): boolean {
    const prefix = runGit(this.rootCwd, ["rev-parse", "--show-prefix"]);
    return prefix.ok && prefix.stdout.length > 0;
  }

  private isRoot(): boolean {
    const prefix = runGit(this.rootCwd, ["rev-parse", "--show-prefix"]);
    return prefix.ok && prefix.stdout === "";
  }

  public canUseWorktrees(): boolean {
    return hasCommittedHead(this.rootCwd) && this.isRoot();
  }

  /** Reattach a saved branch or reuse its still-dirty checkout after a hard exit. */
  public restoreLease(id: string, agent: AgentId, baseSha: string, tip = baseSha): WorktreeLease {
    const path = join(this.baseDir, id);
    const branchName = "xagent/" + id;
    const fail = () => new Error(`无法安全恢复 ${branchName}，请核查分支及目录 ${path}。未切换到当前工作区。`);
    if (!this.isRoot() || !/^[A-Za-z0-9_-]+$/.test(id) ||
        !runGit(this.rootCwd, ["merge-base", "--is-ancestor", tip, "refs/heads/" + branchName]).ok) throw fail();
    mkdirSync(this.baseDir, { recursive: true });
    if (realpathSync.native(this.baseDir) !== join(realpathSync.native(this.rootCwd), ".xagent", "worktrees")) throw fail();
    const reused = existsSync(path);
    if (!reused) {
      const list = runGit(this.rootCwd, ["worktree", "list", "--porcelain", "-z"]);
      if (!list.ok) throw fail();
      const registrations = list.stdout.split("\0\0").map(row => row.split("\0"))
        .filter(fields => fields.includes("branch refs/heads/" + branchName));
      const stale = registrations[0];
      // Git may record Windows short names or macOS /private paths. Only the parent still exists.
      const registered = stale && resolve(stale[0].slice(9));
      if (stale && (registrations.length !== 1 || !stale[0].startsWith("worktree ") ||
          basename(registered) !== id || realpathSync.native(dirname(registered)) !== realpathSync.native(this.baseDir) ||
          !stale.some(field => field.startsWith("prunable")) ||
          stale.some(field => field.startsWith("locked")))) throw fail();
      if (!runGit(this.rootCwd, ["worktree", "add", ...(stale ? ["--force"] : []), path, branchName]).ok) throw fail();
    }
    const common = (dir: string) => runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout;
    const gitDir = common(this.rootCwd);
    if (!gitDir || realpathSync.native(path) !== join(realpathSync.native(this.baseDir), id) ||
        !existsSync(join(path, ".git")) || common(path) !== gitDir || detectGitBranch(path) !== branchName) throw fail();
    return { id, path, branchName, baseSha, agent, reused };
  }

  /** Rehearse the exact merge order printed at handoff, starting from the planning baseline. */
  public async integrate(
    changes: FinalizedLease[],
    check: (cwd: string, pristine: () => boolean) => Promise<IntegrationResult>,
    signal?: AbortSignal
  ): Promise<IntegrationResult> {
    if (changes.some((fin) => fin.error)) return { ok: false, message: "提交失败，无法验证完整改动。" };
    const branches = changes.filter(fin => fin.hasChanges).map(fin => ({ ...fin.lease, tip: fin.tip }));
    if (!branches.length) return { ok: true, message: "" };
    const first = branches[0];
    const temp = this.createLease("integration", first.agent, first.baseSha);
    if (!temp) return { ok: false, message: "无法创建临时集成工作区，未完成验证。" };
    const rehearse = async (): Promise<IntegrationResult> => {
      for (const branch of branches) {
        if (signal?.aborted) return { ok: false, message: "已取消试合并。" };
        if (!branch.tip || runGit(this.rootCwd, ["rev-parse", "--verify", "refs/heads/" + branch.branchName]).stdout !== branch.tip)
          return { ok: false, message: "分支已变化，停止试合并：" + branch.branchName };
        const merge = runGit(temp.path, [
          ...FALLBACK_IDENTITY, "merge", "--no-edit", "--no-gpg-sign", branch.tip,
        ]);
        if (!merge.ok) {
          const files = runGit(temp.path, ["diff", "--name-only", "--diff-filter=U"]).stdout;
          const detail = files ? "冲突文件：\n" + files : merge.stderr || merge.stdout;
          return { ok: false, message: `试合并失败（${branch.branchName}）\n${detail.slice(0, 1800)}` };
        }
      }
      const head = runGit(temp.path, ["rev-parse", "--verify", "HEAD"]);
      if (!head.ok) return { ok: false, message: "无法读取试合并提交。" };
      const pristine = () => !this.hiddenIndex(temp.path) &&
        runGit(temp.path, ["diff", "--quiet", "--no-ext-diff", "--ignore-submodules=none", head.stdout, "--"]).ok &&
        runGit(temp.path, ["diff", "--cached", "--quiet", "--no-ext-diff", head.stdout, "--"]).ok;
      const result = await check(temp.path, pristine);
      if (result.ok && !pristine()) return { ...result, ok:false, message:"集成检查改变了已跟踪文件或索引，无法交付。" };
      if (head.stdout !== runGit(temp.path, ["rev-parse", "--verify", "HEAD"]).stdout)
        return { ok: false, message: "检查期间试合并提交发生变化。" };
      if (result.ok) result.verifiedHead = head.stdout;
      return { ...result, message: `试合并成功（基线 ${first.baseSha.slice(0, 8)}，${branches.length} 个分支）。${result.message}` };
    };
    let result: IntegrationResult;
    try { result = await rehearse(); }
    catch (err) { result = { ok: false, message: String(err) }; }
    this.removeLease(temp, true, true, reason => {
      result.message += "\n保留集成目录 " + temp.path + "：" + reason;
    }, result.installedModules, result.outputs);
    return result;
  }

  public createLease(taskId: string, agent: AgentId, baseSha?: string): WorktreeLease | undefined {
    if (!this.isRoot()) return undefined;
    if (!baseSha) {
      const base = runGit(this.rootCwd, ["rev-parse", "--verify", "HEAD"]);
      if (!base.ok || !base.stdout) return undefined;
      baseSha = base.stdout;
    }

    mkdirSync(this.baseDir, { recursive: true });
    if (realpathSync.native(this.baseDir) !== join(realpathSync.native(this.rootCwd), ".xagent", "worktrees")) return undefined;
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
  public inherit(lease: WorktreeLease, parents: FinalizedLease[]): void {
    const git = (...args: string[]) => runGit(lease.path, args);
    for (const parent of parents) {
      if (parent.error) throw new Error(parent.error);
      if (!parent.tip || git("merge-base", "--is-ancestor", parent.tip, "HEAD").ok) continue;
      const status = git("status", "--porcelain", "--untracked-files=all");
      if (!status.ok || status.stdout || detectGitBranch(lease.path) !== lease.branchName ||
          git("rev-parse", "--verify", "MERGE_HEAD").ok) throw new Error("下游工作区状态异常：" + lease.path);
      const merged = git(...FALLBACK_IDENTITY, "merge", "--no-edit", "--no-gpg-sign", "--no-autostash",
        "--no-overwrite-ignore", parent.tip);
      if (!merged.ok) {
        const files = git("diff", "--name-only", "--diff-filter=U").stdout;
        if (git("rev-parse", "--verify", "MERGE_HEAD").ok) git("merge", "--abort");
        throw new Error("依赖合并失败 " + parent.lease.branchName + " → " + lease.branchName + "：" + (files || merged.stderr));
      }
    }
  }

  private hiddenIndex(path: string): boolean {
    const flags = runGit(path, ["ls-files", "-v", "-z"]);
    return !flags.ok || flags.stdout.split("\0").some(entry => /^[a-zS] /.test(entry));
  }

  public finalizeLease(lease: WorktreeLease, commitMessage: string, maxDiffChars = 48000): FinalizedLease {
    if (detectGitBranch(lease.path) !== lease.branchName || runGit(lease.path, ["rev-parse", "--verify", "MERGE_HEAD"]).ok) {
      return { lease, hasChanges: false, diff: "", error: "工作区分支已变化，保留现场供核查" };
    }
    if (this.hiddenIndex(lease.path)) {
      return { lease, hasChanges: false, diff: "", error: "索引存在隐藏标记或无法核查，请检查 assume-unchanged 和 skip-worktree。" };
    }
    const committed = runGit(lease.path, ["diff", "--raw", "--no-renames", lease.baseSha, "HEAD", "--"]);
    if (!committed.ok || /^:\d+ 160000 /m.test(committed.stdout)) {
      return { lease, hasChanges: false, diff: "", error: "无法安全保存嵌套仓库，保留工作区" };
    }
    const status = runGit(lease.path, ["status", "--porcelain", "--untracked-files=all"]);
    if (!status.ok) {
      return { lease, hasChanges: false, diff: "", error: status.stderr || "git status 失败" };
    }

    if (status.stdout.length > 0) {
      const add = runGit(lease.path, ["add", "-A"]);
      if (!add.ok) {
        return { lease, hasChanges: false, diff: "", error: add.stderr || "git add 失败" };
      }
      // git add records nested repositories as gitlinks, without their files.
      const links = runGit(lease.path, ["diff", "--cached", "--raw", "--no-renames", lease.baseSha, "--"]);
      if (!links.ok || /^:\d+ 160000 /m.test(links.stdout)) {
        return { lease, hasChanges: false, diff: "", error: "无法安全保存嵌套仓库，保留工作区" };
      }
      const staged = runGit(lease.path, ["diff", "--cached", "--name-only", "-z", "HEAD", "--"]);
      if (!staged.ok) return { lease, hasChanges: false, diff: "", error: "无法核对暂存区" };
      if (staged.stdout) {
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
    }

    const tip = runGit(lease.path, ["rev-parse", "--verify", "HEAD"]);
    if (!tip.ok) return { lease, hasChanges: false, diff: "", error: "无法读取分支提交" };
    if (tip.stdout === lease.baseSha) {
      return { lease, hasChanges: false, diff: "" };
    }
    if (!runGit(lease.path, ["merge-base", "--is-ancestor", lease.baseSha, tip.stdout]).ok) {
      return { lease, hasChanges: false, diff: "", error: "无法确认分支基线，保留工作区" };
    }
    const baseline = lease.inherited ?? lease.baseSha;
    if (lease.inherited && !runGit(lease.path, ["merge-base", "--is-ancestor", baseline, tip.stdout]).ok) {
      return { lease, hasChanges: false, diff: "", error: "依赖提交已变化，无法确认子任务改动" };
    }
    // Explicit revision arguments keep Git from probing a long SHA..SHA as a Windows path.
    const stat = runGit(lease.path, ["diff", "--stat", baseline, tip.stdout, "--"]);
    const patch = runGit(lease.path, ["diff", "--no-ext-diff", "--no-textconv", baseline, tip.stdout, "--"], true);
    let patchText = patch.ok ? patch.stdout : "无法完整读取 UTF-8 差异：" + patch.stderr;
    if (patchText.length > maxDiffChars) {
      patchText = `${patchText.slice(0, maxDiffChars)}\n...(diff 过长已截断，完整内容请查看分支 ${lease.branchName})`;
    }
    return {
      lease,
      tip: tip.stdout,
      incomplete: !patch.ok || /^Binary files .* differ$/m.test(patch.stdout) || patch.stdout.length > maxDiffChars,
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

  public removeLease(lease: WorktreeLease, deleteBranch = false, disposable = false, note?: (reason: string) => void, installedModules?: string, outputs?: Record<string, string>): boolean {
    // Only the temporary integration tree may contain intentional merge conflicts.
    // Respect Git locks and late edits. Never prune unrelated worktrees or delete a path behind Git's back.
    if (!/^[A-Za-z0-9_-]+$/.test(lease.id) || lease.path !== join(this.baseDir, lease.id) ||
        lease.branchName !== "xagent/" + lease.id) return false;
    if (this.hiddenIndex(lease.path)) {
      note?.("索引存在隐藏标记或无法核查，保留工作树。");
      return false;
    }
    // Even non-forced Git removal silently deletes ignored outputs.
    const ignored = runGit(lease.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    const generated = disposable && installedModules && modulesIdentity(lease.path) === installedModules;
    // Only ignore whole, previously absent build directories in the disposable
    // integration checkout after successful checks. Keep unknown and untracked files.
    const owned = new Set<string>();
    if (disposable && lease.id.startsWith("integration-") && outputs) {
      for (const name of buildDirectories) {
        if (outputs[name] && modulesIdentity(lease.path, name) === outputs[name]) owned.add(name + "/");
      }
    }
    const files = ignored.stdout.split("\0").filter(file =>
      file && !(generated && file === "node_modules/") && !owned.has(file));
    if (!ignored.ok || files.length) {
      note?.(ignored.ok ? "含 Git 忽略的文件或目录：" + files.slice(0, 12).map(f => JSON.stringify(f)).join("、") +
        (files.length > 12 ? " 等 " + files.length + " 项" : "") : "无法检查忽略文件");
      return false;
    }
    const others = runGit(lease.path, ["ls-files", "--others", "--exclude-standard", "--directory", "-z"]);
    if (!others.ok || others.stdout.split("\0").some(file => file && !(generated && file === "node_modules/"))) {
      note?.("存在未跟踪文件或无法检查 Git 状态");
      return false;
    }
    const args = ["-c", "status.showUntrackedFiles=all", "worktree", "remove", ...(disposable ? ["--force"] : []), lease.path];
    if (!runGit(this.rootCwd, args).ok) return false;
    if (deleteBranch) return runGit(this.rootCwd, ["branch", disposable ? "-D" : "-d", lease.branchName]).ok;
    return true;
  }
}
