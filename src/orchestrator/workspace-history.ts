import { acquireProjectLock, writeOwner } from "../project-lock.js";
import { randomBytes, createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { ProjectAccess, savePrivate, within } from "../project-access.js";
import { TeamStore } from "./team-state.js";

const file = z.object({ bytes: z.string(), mode: z.number().int().min(0).max(0o777) }).nullable();
type FileState = z.infer<typeof file>;
const journal = z.object({
  created: z.number().optional(),
  skipped: z.number().optional(),
  id: z.string().regex(/^[a-f0-9]{12}$/), root: z.string(), base: z.string(),
  changes: z.array(z.object({ path: z.string(), original: z.string().optional(), before: file, after: file })),
  checkedShape: z.boolean().optional(),
  checkedVisibility: z.boolean().optional(),
  checkedIdentities: z.boolean().optional(),
  checkedOrigins: z.boolean().optional(),
});
type Entry = z.infer<typeof journal>;
const historySchema = journal.extend({ previous: z.array(journal).max(9).default([]) });
type Snapshot = { opaque: Set<string>; base: string; files: Map<string, FileState>; skipped: Set<string>; excluded: Set<string>; ignored: Set<string> };

function git(cwd: string, args: string[], diff = false): string {
  const result = spawnSync("git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 && !(diff && result.status === 1)) throw new Error("Git 无法读取工作区或差异过大。");
  return result.stdout;
}

// -v covers skip-worktree / assume-unchanged. Cached diff also distinguishes
// intent-to-add from a staged empty blob with the very same object ID.
const indexArgs = ["ls-files", "--stage", "-v", "-z", "--", "."];
const stagedArgs = ["diff", "--cached", "--ita-invisible-in-index", "--no-renames", "--no-ext-diff",
  "--no-textconv", "--raw", "--no-abbrev", "-z", "HEAD", "--", "."];

function baseState(root: string): string {
  return createHash("sha256")
    .update(git(root, ["rev-parse", "--abbrev-ref", "HEAD"]))
    .update(git(root, ["rev-parse", "--verify", "HEAD"]))
    .update(git(root, indexArgs)).update(git(root, stagedArgs)).digest("hex");
}

function safePath(root: string, path: string): string {
  if (!path || (process.platform === "win32" && path.includes(":")) || /[\\\x00-\x1f]/.test(path) || path.includes("\uFFFD") ||
      path.split("/").some(p => !p || p === "." || p === ".." || /^\.git$/i.test(p) || /[. ]$/.test(p))) {
    throw new Error("不支持的快照路径。");
  }
  const full = resolve(root, path);
  if (!within(root, full)) throw new Error("快照路径超出项目。");
  let dir = dirname(full);
  while (dir !== root) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.isSymbolicLink() || !within(root, realpathSync.native(dir)))) {
      throw new Error("快照目录已变更，拒绝访问。");
    }
    dir = dirname(dir);
  }
  return full;
}

class UnsupportedFile extends Error {}

function readFile(root: string, path: string): FileState {
  const full = safePath(root, path);
  const info = lstatSync(full, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
    throw new UnsupportedFile(`不支持链接、子模块或大于 4 MiB 的文件：${path}`);
  }
  return { bytes: readFileSync(full).toString("base64"), mode: info.mode & 0o777 };
}

// Compare file identities only. Never load contents from ignored paths.
function identity(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st && [st.dev, st.ino].join(":");
}

async function snapshot(root: string, captureOrigins = false): Promise<Snapshot> {
  const run = async (...args: string[]) => (await promisify(execFile)("git",
    ["--no-pager", "-c", "core.fsmonitor=false", ...args],
    { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 })).stdout;
  // Even on a non-repository, wait for every process to release its working directory.
  const results = await Promise.allSettled([
    run("rev-parse", "--abbrev-ref", "HEAD"), run("rev-parse", "--verify", "HEAD"),
    run(...indexArgs), run(...stagedArgs),
    run("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."),
    run("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", "."),
  ]);
  const [branch, head, index, staged, paths, ignored] = results.map(result => {
    if (result.status === "rejected") throw new Error("Git 无法读取工作区或文件清单过大。");
    return result.value;
  });
  const base = createHash("sha256").update(branch).update(head).update(index).update(staged).digest("hex");
  const files = new Map<string, FileState>();
  const skipped = new Set<string>();
  const excluded = new Set<string>();
  let total = 0;
  let nextYield = Date.now() + 8;
  for (const path of paths.split("\0")) {
    if (Date.now() >= nextYield) {
      await setImmediate();
      nextYield = Date.now() + 8;
    }
    if (!path) continue;
    if (/(^|\/)(\.xagent|\.env(?:\..*)?|\.npmrc|\.xagent\.json|[^/]+\.(pem|key))(\/|$)/i.test(path)) {
      if (lstatSync(safePath(root, path), { throwIfNoEntry: false })) excluded.add(key(path));
      continue;
    }
    let state: FileState;
    try { state = readFile(root, path); }
    catch (error) {
      if (!(error instanceof UnsupportedFile)) throw error;
      skipped.add(key(path));
      continue;
    }
    total += state?.bytes.length ?? 0;
    if (files.size >= 10000 || total > 64 * 1024 * 1024) throw new Error("工作区超出快照上限。");
    const actual = state && process.platform === "win32"
      ? relative(root, realpathSync.native(safePath(root, path))).split(sep).join("/") : path;
    files.set(actual, state);
  }
  const opaque = new Set<string>();
  const ignoredPaths = ignored.split("\0").filter(Boolean);
  if (captureOrigins) {
    for (const path of [...ignoredPaths, ...paths.split("\0").filter(p => excluded.has(key(p)) || skipped.has(key(p)))]) {
      if (Date.now() >= nextYield) { await setImmediate(); nextYield = Date.now() + 8; }
      const id = identity(resolve(root, path));
      if (id) opaque.add(id);
    }
  }
  return { base, files, skipped, excluded, opaque, ignored: new Set(ignoredPaths.map(key)) };
}

const key = (path: string) => process.platform === "linux" ? path : path.toLowerCase();
function hidden(snapshot: Snapshot, path: string) {
  const name = key(path);
  if (snapshot.ignored.has(name) || snapshot.skipped.has(name)) return true;
  for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
    if (snapshot.ignored.has(name.slice(0, i + 1))) return true;
  }
  return false;
}

function same(a: FileState, b: FileState): boolean {
  return a?.bytes === b?.bytes && a?.mode === b?.mode;
}

function unchanged(root: string, path: string, expected: FileState) {
  if (!same(readFile(root, path), expected)) return false;
  return !expected || process.platform !== "win32" ||
    relative(root, realpathSync.native(safePath(root, path))).split(sep).join("/") === path;
}

function restoreFile(root: string, path: string, expected: FileState, target: FileState, dest = path): void {
  const full = safePath(root, path);
  const destination = safePath(root, dest);
  const verify = () => {
    if (!unchanged(root, path, expected)) throw new Error(`${path} 已再次修改，停止撤销。`);
    if (path !== dest && (key(path) !== key(dest) || realpathSync.native(full) !== realpathSync.native(destination))) {
      throw new Error("文件名大小写映射已变化，停止撤销。");
    }
  };
  verify();
  if (!target) {
    unlinkSync(full);
    return;
  }
  mkdirSync(dirname(full), { recursive: true });
  const tmp = full + ".xagent-" + randomBytes(6).toString("hex");
  writeFileSync(tmp, Buffer.from(target.bytes, "base64"), { flag: "wx", mode: 0o600 });
  try {
    chmodSync(tmp, target.mode);
    verify();
    renameSync(tmp, destination);
  } finally { rmSync(tmp, { force: true }); }
}

const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color"];
const display = (s: string) => stripVTControlCharacters(s).slice(0, 24000) +
  (s.length > 24000 ? "\n… 差异已截断。" : "");

/** A bounded stack saved in one atomic rename. */
export class WorkspaceHistory {
  private readonly path: string;
  constructor(private readonly access: ProjectAccess) {
    this.path = join(access.dir, "last.json");
  }

  async record<T>(run: () => Promise<T>, note: (text: string) => void): Promise<T> {
    const release = acquireProjectLock(this.access.lockDir, "write.lock");
    const { root } = this.access;
    try {
      let before: Snapshot | undefined;
      try { before = await snapshot(root, true); }
      catch (err) { note(`本轮无法使用 /undo（需要已有提交的 Git 工作区）。${String(err)}`); }
      try {
        return await writeOwner.run(release.token, run);
      } finally {
        if (before) {
          try {
            const after = await snapshot(root);
            if (before.base !== after.base) throw new Error("分支、HEAD 或暂存区已变更。");
            const skipped = new Set([...before.skipped, ...after.skipped]);
            if (skipped.size) note(`/undo 跳过 ${skipped.size} 个链接、子模块或大文件：${display([...skipped].slice(0, 5).join("、"))}`);
            // A tracked file replaced by a directory appears both as a skipped
            // index entry and as new children. Never record only half of that edit.
            const all = new Set([...before.files.keys(), ...after.files.keys(), ...skipped].map(key));
            for (const name of all) {
              for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
                if (all.has(name.slice(0, i))) throw Error("文件与目录互换，已保留原回退点。");
              }
            }
            for (const [name, old] of before.files) {
              if (old && !after.files.has(name) && lstatSync(safePath(root, name), { throwIfNoEntry: false })?.isDirectory()) {
                throw Error("文件已变为目录，已保留原回退点。");
              }
            }
            const changes: Entry["changes"] = [];
            const renamed = new Map<string, string>();
            const oldNames = new Map([...before.files.keys()].map(name => [key(name), name]));
            for (const name of after.files.keys()) {
              const old = oldNames.get(key(name));
              if (old && old !== name && dirname(old) !== dirname(name)) throw Error("目录大小写发生变化，请手动恢复目录名。");
              if (old && old !== name && !before.files.has(name) && !after.files.has(old) &&
                  before.files.get(old) && after.files.get(name) && dirname(old) === dirname(name) &&
                  existsSync(safePath(root, old)) &&
                  realpathSync.native(safePath(root, old)) === realpathSync.native(safePath(root, name))) {
                renamed.set(old, name);
              }
            }
            const destinations = new Set(renamed.values());
            for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
              if (skipped.has(key(path)) || destinations.has(path)) continue;
              if (hidden(before, path) || hidden(after, path)) {
                throw new Error("文件的忽略状态发生变化，已保留原回退点。");
              }
              const a = before.files.get(path) ?? null;
              const dest = renamed.get(path);
              const b = after.files.get(dest ?? path) ?? null;
              if (dest || !same(a, b)) changes.push({ path: dest ?? path, original: dest ? path : undefined, before: a, after: b });
            }
            if (changes.length) {
              if (changes.some(c => c.after) && [...before.files].some(([p,old]) => old && after.skipped.has(key(p)))) {
                throw Error("原文件已超出快照范围，无法安全恢复，请保留备份并手动核查。");
              }
              for (const c of changes) {
                if (!c.after) continue;
                const origin = identity(safePath(root,c.path));
                if (!origin || before.opaque.has(origin)) {
                  throw Error("文件可能来自忽略或跳过的路径，无法安全撤销。");
                }
              }
              // A large file may shrink in place. Its path still exists and is skipped on both sides.
              const present = new Set([...after.files].filter(([, state]) => state).map(([path]) => key(path)));
              if (changes.some(c => c.after) && (
                  [...before.excluded].some(p => !after.excluded.has(p)) ||
                  [...before.ignored].some(p => !after.ignored.has(p)) ||
                  [...before.skipped].some(p => !after.skipped.has(p) && !present.has(p)))) {
                throw Error("排除范围内有路径消失，无法确认文件来源，请手动检查改名。");
              }
              // A newly visible file may have existed before a change to ignore rules.
              if (changes.some(c => /(^|\/)\.gitignore$/i.test(c.path)) &&
                  changes.some(c => !c.before && !before!.files.has(c.path))) {
                throw new Error("忽略规则和文件集合同时变化，无法识别新增文件。");
              }
              const id = randomBytes(6).toString("hex");
              const entry = { id, root, base: before.base, changes, created: Date.now(), skipped: skipped.size, checkedShape: true, checkedVisibility: true, checkedOrigins: true, checkedIdentities: true };
              const previous: Entry[] = [];
              if (existsSync(this.path)) {
                const { previous: older, ...last } = this.read();
                let remaining = 128 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(entry));
                for (const item of [last, ...older]) {
                  remaining -= Buffer.byteLength(JSON.stringify(item));
                  if (previous.length >= 9 || remaining < 0) break;
                  previous.push(item);
                }
              }
              mkdirSync(this.access.dir, { recursive: true, mode: 0o700 });
              savePrivate(this.path, { ...entry, previous });
              note(`已记录 ${changes.length} 个文件的改动，可用 /diff 查看，/undo 预览回退。`);
            }
          } catch (err) { note(`本轮未生成回退点。${String(err)}`); }
        }
      }
    } finally { release(); }
  }

  private read() {
    if (!existsSync(this.path)) throw new Error("没有可用的工作区回退点。隔离任务请使用 /diff 任务ID。");
    const result = historySchema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
    if (!result.success || [result.data, ...result.data.previous].some(e => e.root !== this.access.root)) {
      throw new Error("回退点损坏或不属于当前项目。");
    }
    return result.data;
  }

  list(): string {
    if (!existsSync(this.path)) return "没有可用的工作区回退点。";
    const top = this.read();
    return ["从新到旧逐次撤销，请用 /undo 预览最新记录。", ...[top, ...top.previous].map((entry, i) =>
      `${i + 1}. ${entry.id} · ${entry.changes.length} 个文件 · ${entry.created ? new Date(entry.created).toLocaleString() : "旧版记录"}` +
      (entry.skipped ? ` · 跳过 ${entry.skipped} 项` : ""))].join("\n");
  }

  diff(task = ""): string {
    const { root } = this.access;
    if (task === "current" || (!task && !existsSync(this.path))) {
      if (!this.access.trusted) throw new Error("没有可用记录。查看当前 Git 变更需要信任项目。");
      const tracked = git(root, ["diff", ...diffOptions, "HEAD", "--", "."]);
      const extra = git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", "."])
        .split("\0").filter(Boolean).map(path => "未跟踪 " + path);
      return display(["当前工作区相对 HEAD 的变化（包括手动修改，不是回退点）",
        tracked || "无已跟踪文件改动。", ...extra].join("\n"));
    }
    if (task) {
      const state = new TeamStore(root).getTask(task);
      if (!state.isolated || !state.branches.length) throw new Error("没有隔离分支，请使用 /diff 查看工作区记录。");
      return display(state.branches.map(b => {
        const title = "xagent/" + b.id;
        if (!b.tip) return title + " 尚未保存提交";
        return title + "\n" + git(root, ["diff", ...diffOptions, b.baseSha, b.tip, "--"]);
      }).join("\n"));
    }
    const { id, changes } = this.read();
    // Deep project state paths can exceed Windows' mkdtemp and Git limits.
    const dir = mkdtempSync(join(tmpdir(), "xa-diff-"));
    try {
      const lines = [`工作区记录 ${id} · ${changes.length} 个文件`];
      for (const c of changes) {
        lines.push(c.original ? `重命名 ${c.original} → ${c.path}` : `${!c.before ? "新增" : !c.after ? "删除" : "修改"}  ${c.path}`);
        if (c.before?.mode !== c.after?.mode && c.before && c.after) {
          lines.push(`权限 ${c.before.mode.toString(8)} → ${c.after.mode.toString(8)}`);
        }
        for (const key of ["before", "after"] as const) {
          writeFileSync(join(dir, key), Buffer.from(c[key]?.bytes ?? "", "base64"), { mode: 0o600 });
        }
        const diff = git(dir, ["diff", "--no-index", ...diffOptions, "--", "before", "after"], true);
        lines.push(/^Binary files /m.test(diff.split("\n@@")[0]) ? "二进制内容有变化" : diff.split("\n").slice(4).join("\n"));
        if (lines.join("\n").length > 24000) break;
      }
      return display(lines.join("\n"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  undo(confirm = ""): string {
    const { root } = this.access;
    const { id, base, changes, previous, skipped, checkedVisibility, checkedShape, checkedOrigins, checkedIdentities } = this.read();
    if (skipped && !checkedShape && changes.some(c => !c.before && c.path.includes("/"))) {
      throw Error("旧回退点含跳过的路径，无法排除文件与目录互换。请手动核对 /diff。");
    }
    if ((!checkedVisibility || !checkedOrigins || !checkedIdentities) && changes.some(c => !c.before)) {
      throw new Error("旧版回退点无法确认新增文件的来源，已禁止自动删除。请通过 /diff 核对后手动处理。");
    }
    if (!confirm) {
      return stripVTControlCharacters([`将恢复以下 ${changes.length} 个文件到本轮开始时的内容。执行期间的手动编辑也会被撤销。`,
        "撤销前会在项目外保存将被移除或覆盖的内容，完成后显示恢复目录。",
        ...(skipped ? [`此回退点未包含 ${skipped} 个链接、子模块或大文件。`] : []),
        ...changes.map(c => c.original ? `恢复 ${c.path} → ${c.original}` : (c.before ? "恢复 " : "移除新增 ") + c.path)].join("\n")) +
        `\n确认请执行 /undo --confirm ${id} 或 xagent undo --confirm ${id}`;
    }
    if (confirm !== id) throw new Error("确认 ID 不匹配，请重新预览。");
    if (!this.access.canWrite) throw new Error("撤销需要临时授权或信任项目。");
    const release = acquireProjectLock(this.access.lockDir, "write.lock");
    try {
      if (this.read().id !== id || baseState(root) !== base) throw new Error("回退点、分支或暂存区已变化，停止撤销。");
      for (const c of changes) {
        if (!unchanged(root, c.path, c.after)) throw new Error(`${c.path} 已再次修改，停止撤销。`);
      }
      const additions = changes.filter(c => !c.before);
      if (additions.length) {
        const ignored = new Set(git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "."]).split("\0").map(key));
        if (additions.some(c => ignored.has(key(c.path)))) throw Error("文件已被忽略，无法安全撤销。");
      }
      // A new path can be the only copy of an ignored or out-of-scope file.
      // Keep its verified bytes even after popping the undo journal.
      const affected = changes.filter(c => c.after);
      let recovery: string | undefined;
      if (affected.length) {
        recovery = join(this.access.dir, "undo-" + id + "-" + randomBytes(6).toString("hex"));
        mkdirSync(recovery, { mode: 0o700 });
        const manifest = affected.map((c,i) => {
          const name = String(i + 1) + ".bak";
          const bytes = Buffer.from(c.after!.bytes,"base64");
          const path = join(recovery!,name);
          writeFileSync(path,bytes,{ mode: 0o600, flag: "wx", flush: true });
          if (!readFileSync(path).equals(bytes)) throw Error("撤销备份校验失败，未修改工作区。");
          return { name, path: c.path, mode: c.after!.mode };
        });
        savePrivate(join(recovery,"manifest.json"),manifest,true);
      }
      this.access.consumeWrite();
      const restored: typeof changes = [];
      try {
        for (const c of changes) {
          restoreFile(root, c.path, c.after, c.before, c.original);
          restored.push(c);
        }
        if (previous.length) savePrivate(this.path, { ...previous[0], previous: previous.slice(1) });
        else unlinkSync(this.path);
      } catch (err) {
        const failed = [];
        for (const c of restored.reverse()) {
          try { restoreFile(root, c.original ?? c.path, c.before, c.after, c.path); }
          catch { failed.push(c.path); }
        }
        if (failed.length) throw new Error(`回退未完成，请检查 ${failed.join(", ")}，备份位于 ${this.path}`);
        throw err;
      }
      return `已撤销 ${id}，恢复 ${changes.length} 个文件。Git 暂存区和提交未改变。` +
        (recovery ? "\n恢复目录 " + recovery + "（按 manifest.json 对照 .bak 文件，确认后可手动清理）" : "");
    } finally { release(); }
  }
}
