import { acquireProjectLock, acquireTaskLock } from "../src/project-lock.js";
import "./task-env.js";
import { createHash } from "node:crypto";
import { renameSync, readdirSync } from "node:fs";
import { migrateLegacy } from "../src/project-state.js";
import { ProjectMemory } from "../src/orchestrator/project-memory.js";
import { WorktreeManager } from "../src/orchestrator/worktree.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectAccess, scopedDirectory } from "../src/project-access.js";
import { WorkspaceHistory } from "../src/orchestrator/workspace-history.js";
import { OrchestratorEngine } from "../src/orchestrator/engine.js";
import { TeamStore } from "../src/orchestrator/team-state.js";
import { cleanTeam } from "../src/orchestrator/team-clean.js";
import { inferExtraWritableDirs, type XAgentConfig } from "../src/config.js";
import type { AgentId, ProviderAdapter, RunTurnOptions } from "../src/types.js";

let dir: string, root: string, state: string;
const fault = vi.hoisted(() => ({ destination: "" }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, renameSync(from: string, to: string) {
    if (to === fault.destination) throw new Error("simulated write failure");
    fs.renameSync(from, to);
  }};
});
let access: ProjectAccess, history: WorkspaceHistory;
const path = (p: string) => join(root, p);
const write = (p: string, content: string) => writeFileSync(path(p), content);
const read = (p: string) => readFileSync(path(p), "utf8");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
const record = (fn: () => void) => history.record(async () => fn(), () => {});
function id() {
  const match = history.undo().match(/--confirm ([a-f0-9]{12})/);
  if (!match) throw new Error("missing preview");
  return match[1];
}
function init() {
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  write("a", "original\n");
  write("b", "second\n");
  write(".gitignore", "ignored\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  access.change("allow");
}

beforeEach(() => {
  fault.destination = "";
  dir = mkdtempSync(join(tmpdir(), "xa-test-"));
  root = join(dir, "工作 目录");
  mkdirSync(root);
  state = join(dir, "state");
  access = new ProjectAccess(root, state);
  history = new WorkspaceHistory(access);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("persists trust outside the project, with exact directory scope and revocation", () => {
  write(".xagent.json", '{"defaultMode":"write"}');
  expect(access.canWrite).toBe(false);
  access.change("allow");
  const other = new ProjectAccess(root, state);
  expect(other.trusted).toBe(true);
  mkdirSync(path("sub"));
  expect(new ProjectAccess(path("sub"), state).trusted).toBe(false);
  other.change("revoke");
  expect(access.canWrite).toBe(false);
  expect(() => access.consumeWrite()).toThrow();
});

it("does not grant directories mentioned in prompts and rejects escapes via links", () => {
  expect(inferExtraWritableDirs("Desktop 桌面 " + dir, root)).toEqual([]);
  mkdirSync(path("sub"));
  expect(scopedDirectory(root, "sub")).toBe(join(access.root, "sub"));
  expect(() => scopedDirectory(root, "..")).toThrow();
  mkdirSync(join(dir, "external"));
  symlinkSync(join(dir, "external"), path("link"), "junction");
  expect(() => scopedDirectory(root, "link")).toThrow();
});

function makeEngine(run: (o: RunTurnOptions) => void) {
  const adapter = { runTurn: async (o: RunTurnOptions) => {
    run(o);
    return { agent: "claude", ok: true, text: "ok", toolCalls: [], thinking: "", durationMs: 1 };
  }};
  return new OrchestratorEngine({
    access, cwd: root, providers: { claude: adapter } as unknown as Record<AgentId, ProviderAdapter>,
    config: { defaultMode: "write", defaultAgent: "claude", enableSubagents: true,
      maxContextHandoffChars: 6000, useWorktreeForTeam: true } as XAgentConfig,
  });
}

it("starts read-only, blocks team writes, and consumes one grant including failed calls", async () => {
  const run = vi.fn();
  const engine = makeEngine(run);
  expect(engine.getMode()).toBe("readonly");
  expect(() => engine.setMode("write")).toThrow();
  expect(await engine.runTeamWorkflow("blocked")).toBe(false);
  await engine.runSingleTurn("claude", "read");
  expect(run.mock.calls[0][0]).toMatchObject({ mode: "readonly", allowSubagents: false });
  access.change("once");
  engine.setMode("write");
  run.mockImplementationOnce(() => { throw new Error("provider failed"); });
  await expect(engine.runSingleTurn("claude", "edit")).rejects.toThrow("provider failed");
  expect(run.mock.calls[1][0]).toMatchObject({ mode: "write", allowSubagents: false });
  expect(engine.getMode()).toBe("readonly");
  expect(access.canWrite).toBe(false);
});

it("rolls back an interrupted multi-file undo and keeps the checkpoint usable", async () => {
  init();
  await record(() => { write("a", "one"); write("b", "two"); });
  const token = id();
  fault.destination = join(access.root, "b");
  expect(() => history.undo(token)).toThrow("simulated write failure");
  expect(read("a")).toBe("one");
  expect(read("b")).toBe("two");
  fault.destination = "";
  history.undo(token);
  expect(read("a")).toBe("original\n");
  expect(read("b")).toBe("second\n");
}, 15000);

it("captures engine writes and blocks stale authorization", async () => {
  init();
  const engine = makeEngine(() => write("a", "task\n"));
  await engine.runSingleTurn("claude", "edit");
  expect(history.diff()).toContain("+task");
  access.change("revoke");
  await expect(engine.runSingleTurn("claude", "edit")).rejects.toThrow("未获");
  expect(() => history.undo(id())).toThrow("信任");
  access.change("once");
  history.undo(id());
  expect(access.canWrite).toBe(false);
  expect(read("a")).toBe("original\n");
}, 15000);

it("restores dirty and staged data, deleted files and new files across restarts", async () => {
  init();
  // A long home directory must not break Windows diff preview creation.
  state = join(state, "nested-user-profile-".repeat(8));
  access = new ProjectAccess(root, state);
  access.change("allow");
  history = new WorkspaceHistory(access);
  write("a", "staged\n");
  git("add", "a");
  write("a", "手动修改\n");
  write("preexisting", "old");
  await record(() => {
    write("a", "new\n");
    unlinkSync(path("b"));
    write("preexisting", "edit");
    write("新 文件", "added");
    write("ignored", "ignore me");
    write(".env", "private");
  });
  history = new WorkspaceHistory(new ProjectAccess(root, state));
  const diff = history.diff();
  expect(diff).toContain("-手动修改");
  expect(diff).toContain("+new");
  expect(diff).toContain("新增  新 文件");
  expect(diff).not.toContain("private");
  expect(history.diff("current")).toContain("未跟踪");
  expect(() => history.undo("bad")).toThrow("ID");
  const token = id();
  expect(read("a")).toBe("new\n");
  history.undo(token);
  expect(read("a")).toBe("手动修改\n");
  expect(git("show", ":a")).toBe("staged");
  expect(read("preexisting")).toBe("old");
  expect(read("b")).toBe("second\n");
  expect(existsSync(path("新 文件"))).toBe(false);
  expect(read("ignored")).toBe("ignore me");
  expect(read(".env")).toBe("private");
  expect(() => history.undo(token)).toThrow("没有可用");
}, 15000);

it.each(["late edit", "staging", "branch", "symlink"])("refuses the entire undo after %s", async scenario => {
  init();
  mkdirSync(path("folder"));
  await record(() => { write("a", "task"); write("folder/b", "task"); });
  const token = id();
  if (scenario === "late edit") write("folder/b", "user");
  if (scenario === "staging") git("add", "a");
  if (scenario === "branch") git("checkout", "-qb", "other");
  if (scenario === "symlink") {
    rmSync(path("folder"), { recursive: true });
    mkdirSync(join(dir, "external"));
    writeFileSync(join(dir, "external", "b"), "task");
    symlinkSync(join(dir, "external"), path("folder"), "junction");
  }
  expect(() => history.undo(token)).toThrow();
  expect(read("a")).toBe("task");
  expect(read("folder/b")).toBe(scenario === "late edit" ? "user" : "task");
}, 15000);

it("keeps partial work recoverable, rejects overlapping writes and invalidates stale IDs", async () => {
  init();
  await expect(history.record(async () => {
    await expect(record(() => {})).rejects.toThrow("锁定");
    write("a", "partial");
    throw new Error("cancelled");
  }, () => {})).rejects.toThrow("cancelled");
  const token = id();
  await record(() => write("a", "later"));
  expect(() => history.undo(token)).toThrow("ID");
  history.undo(id());
  expect(read("a")).toBe("partial");
}, 15000);

it("shows isolated task commits without touching the workspace", async () => {
  init();
  const store = new TeamStore(root);
  const task = store.create("demo", true);
  const baseSha = git("rev-parse", "HEAD");
  write("a", "team\n");
  git("commit", "-qam", "team change");
  task.branches.push({ id: "demo", sub: "demo", baseSha, tip: git("rev-parse", "HEAD") });
  await store.run(task, async () => true);
  expect(history.diff(task.id)).toContain("+team");
  expect(() => history.diff("../bad")).toThrow();
  expect(() => history.undo()).toThrow();
}, 15000);

it("pops checkpoints in order after restart, preserving skipped files and manual edits", async () => {
  init();
  write("large", "x".repeat(4 * 1024 * 1024 + 1));
  await record(() => write("a", "one"));
  const first = id();
  await record(() => { write("a", "two"); write("large", "small now"); });
  const second = id();
  history = new WorkspaceHistory(access);
  expect(history.list()).toContain(first);
  expect(history.list()).toContain(second);
  expect(history.undo()).toContain("未包含");
  expect(() => history.undo(first)).toThrow("ID");
  history.undo(second);
  expect(read("large")).toBe("small now");
  expect(read("a")).toBe("one");
  write("a", "manual");
  expect(() => history.undo(first)).toThrow("再次修改");
  write("a", "one");
  history.undo(first);
  expect(read("a")).toBe("original\n");
  expect(history.list()).toContain("没有可用");
}, 20000);

it("cleans only recorded merged branches after rechecking the preview and permission", async () => {
  init();
  const store = new TeamStore(root);
  const baseSha = git("rev-parse", "HEAD");
  const done = store.create("completed", true);
  const saved = { id: "demo-codex-123456789abc", sub: "demo", baseSha, tip: baseSha };
  done.branches.push(saved);
  done.attempts = [{ agent: "codex", model: "mock", kind: "general", ok: true }];
  const ref = "xagent/" + saved.id;
  git("branch", ref);
  git("branch", "xagent/unrelated");
  await store.run(done, async () => true);
  const failed = store.create("failed", false);
  await store.run(failed, async () => false);
  const preview = cleanTeam(access, false);
  const token = preview.match(/--confirm ([a-f0-9]{12})/)![1];
  expect(preview).toContain(ref);
  expect(() => cleanTeam(access, false, token)).toThrow("WRITE");
  git("switch", "-q", ref);
  expect(() => cleanTeam(access, true, token)).toThrow("变化");
  git("switch", "-q", "-");
  const next = store.create("new", false);
  await store.run(next, async () => true);
  expect(() => cleanTeam(access, true, token)).toThrow("变化");
  const current = cleanTeam(access, true).match(/--confirm ([a-f0-9]{12})/)![1];
  expect(cleanTeam(access, true, current)).toContain("2 条任务记录");
  expect(git("branch", "--list", ref)).toBe("");
  expect(git("branch", "--list", "xagent/unrelated")).toContain("unrelated");
  expect(store.recentAttempts()).toEqual(done.attempts);
  expect(store.getTask(failed.id).status).toBe("failed");
}, 30000);

it("keeps unmerged work and its record even when no checkout remains", async () => {
  init();
  const store = new TeamStore(root);
  const baseSha = git("rev-parse", "HEAD");
  const task = store.create("pending merge", true);
  const name = "demo-agy-0123456789ab";
  git("switch", "-q", "-c", "xagent/" + name);
  write("a", "unmerged");
  git("commit", "-qam", "pending");
  task.branches.push({ id: name, baseSha, tip: git("rev-parse", "HEAD"), sub: "demo" });
  git("switch", "-q", "-");
  await store.run(task, async () => true);
  expect(cleanTeam(access, true)).toContain("没有可安全清理");
  expect(store.getTask(task.id).status).toBe("done");
  expect(git("show", "xagent/" + name + ":a")).toBe("unmerged");
}, 15000);

it("imports a legacy checkpoint and bounds the undo stack at ten", async () => {
  init();
  await record(() => write("a", "legacy"));
  const file = join(access.dir, "last.json");
  const old = JSON.parse(readFileSync(file, "utf8"));
  delete old.previous;
  delete old.created;
  delete old.skipped;
  writeFileSync(file, JSON.stringify(old));
  expect(history.list()).toContain("旧版记录");
  for (let i = 0; i < 10; i++) await record(() => write("a", String(i)));
  expect(history.list()).not.toContain(old.id);
  expect(history.list().match(/^[0-9]+\. /gm)).toHaveLength(10);
}, 30000);

it("retains the last checkpoint after an empty write and a failed empty turn", async () => {
  init();
  await record(() => write("a", "change"));
  const token = id();
  await record(() => {});
  await expect(record(() => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
  expect(id()).toBe(token);
  history.undo(token);
  expect(read("a")).toBe("original\n");
}, 20000);

it("preserves single-use permission when the project is busy", async () => {
  const engine = makeEngine(vi.fn());
  access.change("once");
  engine.setMode("write");
  await history.record(async () => {
    await expect(engine.runSingleTurn("claude", "edit")).rejects.toThrow("锁定");
  }, () => {});
  expect(access.singleUse).toBe(true);
});

it("recovers a write lock only when its owner has exited", async () => {
  const finished = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  expect(finished.status).toBe(0);
  mkdirSync(access.dir, { recursive: true });
  const lock = join(access.dir, "write.lock");
  writeFileSync(lock, String(finished.pid));
  await record(() => {});
  expect(existsSync(lock)).toBe(false);
  writeFileSync(lock, "invalid");
  await expect(record(() => {})).rejects.toThrow("锁定");
  expect(readFileSync(lock, "utf8")).toBe("invalid");
});

it("invalidates persistent trust when a project config changes or disappears", () => {
  write(".xagent.json", "{}");
  access.change("allow");
  expect(access.trusted).toBe(true);
  write(".xagent.json", '{"defaultMode":"write"}');
  expect(access.trusted).toBe(false);
  access.change("allow");
  unlinkSync(path(".xagent.json"));
  expect(access.trusted).toBe(false);
});

it("inherits trust only for managed worktrees with matching configuration", () => {
  const lease = path(".xagent/worktrees/lease");
  mkdirSync(lease, { recursive: true });
  access.change("allow");
  expect(access.trustsLease(lease)).toBe(true);
  expect(access.trustsLease(root)).toBe(false);
  write(".mcp.json", "{}");
  expect(access.trusted).toBe(false);
  access.change("allow");
  expect(access.trustsLease(lease)).toBe(false);
  writeFileSync(join(lease, ".mcp.json"), "{}");
  expect(access.trustsLease(lease)).toBe(true);
  mkdirSync(path(".claude"));
  write(".claude/settings.json", "{}");
  expect(access.trusted).toBe(false);
});

it("expires the team grant on preflight failure without calling a model", async () => {
  const calls = vi.fn();
  const engine = makeEngine(calls);
  access.change("once");
  engine.setMode("write");
  expect(await engine.runTeamWorkflow("test")).toBe(false);
  expect(calls).not.toHaveBeenCalled();
  expect(access.singleUse).toBe(false);
  expect(engine.getMode()).toBe("readonly");
});

it("captures new files even when ordinary git status hides them, and guards late files", () => {
  init();
  git("config", "status.showUntrackedFiles", "no");
  const mgr = new WorktreeManager(root);
  const lease = mgr.createLease("demo", "claude")!;
  writeFileSync(join(lease.path, "new.txt"), "keep");
  expect(mgr.finalizeLease(lease, "new").hasChanges).toBe(true);
  expect(git("show", lease.branchName + ":new.txt")).toBe("keep");
  writeFileSync(join(lease.path, "late"), "late");
  expect(mgr.removeLease(lease)).toBe(false);
  expect(existsSync(join(lease.path, "late"))).toBe(true);
}, 20000);

it.each([".gitignore", ".git/info/exclude"])("does not treat visibility via %s as creation or deletion", async rules => {
  init();
  await record(() => write("a", "checkpoint"));
  const original = id();
  mkdirSync(path("secret"));
  write("secret/original", "user data");
  await record(() => write(rules, "secret/\n"));
  expect(id()).toBe(original);
  await record(() => write(rules, ""));
  expect(id()).toBe(original);
  history.undo(original);
  expect(read("secret/original")).toBe("user data");
}, 30000);

it.runIf(process.platform === "win32")("undoes case-only renames with content changes", async () => {
  init();
  write("demo.txt", "before");
  await record(() => { renameSync(path("demo.txt"), path("Demo.txt")); write("Demo.txt", "after"); });
  history.undo(id());
  expect(readdirSync(root)).toContain("demo.txt");
  expect(read("demo.txt")).toBe("before");
}, 15000);

it("does not restore an unrelated detached checkout", async () => {
  init();
  git("checkout", "-q", "--detach");
  const store = new TeamStore(root);
  const task = store.create("old", false);
  task.workspaceBranch = "HEAD";
  task.detachedHead = git("rev-parse", "HEAD");
  await store.run(task, async () => false);
  git("commit", "-qm", "new", "--allow-empty");
  const engine = makeEngine(() => { throw Error("unexpected"); });
  engine.setUseWorktree(false);
  const notes: string[] = [];
  expect(await engine.resumeTeamWorkflow("retry", task.id, { onSystemNote: note => notes.push(note) })).toBe(false);
  expect(notes.join("")).toContain("游离 HEAD");
}, 15000);

it("isolates memory and tasks on same-path replacement", async () => {
  init();
  const mem = new ProjectMemory(root);
  expect(mem.command("add preference legacyunique").ok).toBe(true);
  const store = new TeamStore(root);
  const task = store.create("private", false);
  await store.run(task, async () => false);
  renameSync(root, join(dir, "old"));
  mkdirSync(root);
  expect(new ProjectMemory(root).context("legacyunique")).not.toContain("legacyunique");
  expect(() => new TeamStore(root).getTask(task.id)).toThrow();
  expect(() => store.getTask(task.id)).toThrow();
  expect(mem.withContext({ prompt: "legacyunique", mode: "readonly", cwd: root }).systemContext).toBeUndefined();
});

it("requires explicit approval before importing legacy path-only records", () => {
  init();
  const old = join(process.env.XAGENT_MEMORY_DIR!, createHash("sha256").update(access.root).digest("hex"));
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "disabled"), "");
  const code = migrateLegacy(access, "memory").match(/--confirm (\w+)/)![1];
  expect(() => migrateLegacy(access, "memory", "invalid")).toThrow();
  expect(existsSync(old)).toBe(true);
  expect(migrateLegacy(access, "memory", code)).toContain("已迁移");
  expect(new ProjectMemory(root).context("anything")).toBe("");
});

it.each(["a", "new-file"])("keeps the prior checkpoint for file/directory swaps: %s", async name => {
  init();
  if (name !== "a") write(name, "before");
  await record(() => write("b", "checkpoint"));
  const previous = id();
  const notes: string[] = [];
  await history.record(async () => {
    renameSync(path(name), join(dir, "saved"));
    mkdirSync(path(name));
    write(name + "/index.js", "child");
  }, msg => notes.push(msg));
  expect(notes.join(" ")).toContain("目录");
  expect(id()).toBe(previous);
  expect(read(name + "/index.js")).toBe("child");
  await record(() => {
    renameSync(path(name), join(dir, "children"));
    write(name, "new file");
  });
  expect(id()).toBe(previous);
  expect(read(name)).toBe("new file");
}, 15000);

it("recovers abandoned recovery claims, excludes external MCP and protects a new owner", () => {
  mkdirSync(access.dir, { recursive: true });
  const file = join(access.dir, "write.lock");
  const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  writeFileSync(file, String(dead.pid));
  writeFileSync(file + ".recovery", String(dead.pid));
  const unlock = acquireProjectLock(access.dir, "write.lock");
  try {
    vi.stubEnv("XAGENT_WRITE_OWNER", undefined);
    expect(() => acquireProjectLock(access.dir, "subagent.lock")).toThrow();
    vi.stubEnv("XAGENT_WRITE_OWNER", unlock.token);
    const nested = acquireProjectLock(access.dir, "subagent.lock");
    expect(() => acquireProjectLock(access.dir, "subagent.lock")).toThrow();
    nested();
    unlock();
    expect(() => acquireProjectLock(access.dir, "subagent.lock")).toThrow();
    const next = acquireProjectLock(access.dir, "write.lock");
    unlock();
    expect(() => acquireProjectLock(access.dir, "write.lock")).toThrow();
    next();
    const task = "abcdefabcdef";
    writeFileSync(join(access.dir, task + ".lock"), String(dead.pid));
    const release = acquireTaskLock(access.dir, task);
    expect(() => acquireTaskLock(access.dir, task)).toThrow();
    release();
  } finally { vi.unstubAllEnvs(); }
});

it.runIf(process.platform === "win32")("canonicalizes trust, locks and state across case aliases", async () => {
  const alias = new ProjectAccess(root.toUpperCase(), state);
  access.change("allow");
  expect(alias.dir).toBe(access.dir);
  expect(alias.trusted).toBe(true);
  alias.change("revoke");
  expect(access.trusted).toBe(false);
  const m = new ProjectMemory(root);
  m.command("add project-note");
  expect(new ProjectMemory(root.toUpperCase()).command("list").text).toContain("project-note");
  const store = new TeamStore(root);
  await store.run(store.create("same-folder", true), async () => true);
  expect(new TeamStore(root.toUpperCase()).describe()).toContain("same-folder");
});

it("does not reject a staged edit reverted before finalization", () => {
  init();
  const mgr = new WorktreeManager(root);
  const lease = mgr.createLease("step", "codex")!;
  const file = join(lease.path, "a");
  writeFileSync(file, "draft");
  execFileSync("git", ["add", "a"], { cwd: lease.path });
  writeFileSync(file, "original\n");
  const fin = mgr.finalizeLease(lease, "nothing");
  expect(fin.error).toBeUndefined();
  expect(fin.hasChanges).toBe(false);
}, 15000);

it.each([".env.example", "ignored", "large.txt"])("never undoes only the visible half of a move from %s", async source => {
  init();
  write(source, source === "large.txt" ? "x".repeat(4194305) : "private");
  await record(() => write("a", "earlier"));
  const old = id();
  await record(() => {
    renameSync(join(root, source), join(root, "visible.txt"));
    if (source === "large.txt") write("visible.txt", "short");
  });
  expect(id()).toBe(old);
  history.undo(old);
  expect(existsSync(join(root, "visible.txt"))).toBe(true);
});

it("shares write ownership across a checkout without extending trust", async () => {
  init();
  mkdirSync(join(root, "sub"));
  const child = new ProjectAccess(join(root, "sub"), state);
  expect(child.trusted).toBe(false);
  await history.record(async () => {
    await expect(new WorkspaceHistory(child).record(async () => {}, () => {})).rejects.toThrow("锁定");
  }, () => {});
});

it("rechecks visibility before removing additions", async () => {
  init();
  await record(() => write("new.txt", "keep"));
  const token = id();
  write(".git/info/exclude", "new.txt\n");
  expect(() => history.undo(token)).toThrow("忽略");
  expect(existsSync(join(root, "new.txt"))).toBe(true);
});

it.each(["--assume-unchanged", "--skip-worktree"])("keeps edits hidden behind %s", flag => {
  init();
  const manager = new WorktreeManager(root);
  const lease = manager.createLease("hidden", "codex")!;
  execFileSync("git", ["update-index", flag, "a"], { cwd: lease.path });
  writeFileSync(join(lease.path, "a"), "private edit");
  expect(manager.finalizeLease(lease, "hidden").error).toMatch(/索引/);
  expect(manager.removeLease(lease, true)).toBe(false);
  expect(readFileSync(join(lease.path, "a"), "utf8")).toBe("private edit");
}, 20000);

it.each(["a","ignored",".env.local"])("keeps a moved draft when %s is replaced", async source => {
  init();
  write(source,"user draft");
  await record(() => {
    renameSync(path(source),path("backup.txt"));
    write(source,source === "a" ? "z".repeat(4194305) : "new draft");
  });
  expect(history.list()).toContain("没有可用");
  expect(read("backup.txt")).toBe("user draft");
},15000);

it("creates a private journal for the first temporary grant in a subdirectory", async () => {
  init();
  mkdirSync(path("sub"));
  write("sub/test","old");
  const sub = new ProjectAccess(path("sub"),state);
  sub.change("once");
  const journal = new WorkspaceHistory(sub);
  await journal.record(async () => write("sub/test","new"),() => {});
  expect(journal.undo()).toContain("test");
},15000);

it.runIf(process.platform === "win32")("rejects a case change after preview", async () => {
  init();
  await record(() => write("new.txt","new"));
  const token = id();
  renameSync(path("new.txt"),path("NEW.txt"));
  expect(() => history.undo(token)).toThrow("再次修改");
  expect(read("NEW.txt")).toBe("new");
},15000);

it("preserves the only copy of overwritten ignored data outside the popped journal",async () => {
  init();
  write("ignored","private draft");
  await record(() => { write("backup",read("ignored")); write("ignored","new"); });
  const token = id();
  history.undo(token);
  const backupDir = join(access.dir,readdirSync(access.dir).find(d => d.startsWith("undo-"+token+"-"))!);
  const manifest = JSON.parse(readFileSync(join(backupDir,"manifest.json"),"utf8"));
  expect(manifest[0].path).toBe("backup");
  expect(readFileSync(join(backupDir,manifest[0].name),"utf8")).toBe("private draft");
  expect(existsSync(path("backup"))).toBe(false);
},15000);

it.each(["--skip-worktree","--assume-unchanged","intent"])("invalidates undo after %s changes", async flag => {
  init();
  if (flag === "intent") { write("empty",""); git("add","-N","empty"); }
  await record(() => write("a","edited"));
  const token = id();
  if (flag === "intent") git("add","empty");
  else git("update-index",flag,"a");
  expect(() => history.undo(token)).toThrow("暂存区");
  expect(read("a")).toBe("edited");
},15000);

it("shows every deletion including paths beyond the diff display limit", async () => {
  init();
  const name = (i:number) => "x".repeat(90) + i;
  await record(() => { for (let i=0;i<300;i++) write(name(i),"x"); });
  const preview = history.undo();
  expect(preview.length).toBeGreaterThan(24000);
  for (let i=0;i<300;i++) expect(preview).toContain(name(i));
},30000);
