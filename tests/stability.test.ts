import "./task-env.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SharedBlackboard } from "../src/orchestrator/blackboard.js";
import { TeamStore } from "../src/orchestrator/team-state.js";
import { modulesIdentity } from "../src/orchestrator/team-checks.js";
import { WorktreeManager } from "../src/orchestrator/worktree.js";
import { runJsonlSubprocess } from "../src/providers/subprocess.js";

function child(script: string, overrides: Partial<Parameters<typeof runJsonlSubprocess>[0]> = {}) {
  return runJsonlSubprocess({
    binary: process.execPath, args: ["-e", script], cwd: process.cwd(), onLine: () => {}, ...overrides,
  });
}

it("prevents a second process from taking an active checkpoint and releases it after failure", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa-lock-"));
  const store = new TeamStore(cwd);
  const state = store.create("lock", true);
  try {
    await store.run(state, async () => {
      const contender = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { TeamStore } from "./src/orchestrator/team-state.ts";
        const store = new TeamStore(process.argv[1]);
        const state = JSON.parse(process.argv[2]);
        try {
          await store.run(state, async () => true);
          process.exitCode = 1;
        } catch (e) { console.log(e.message); }
      `, cwd, JSON.stringify(state)], { env: { ...process.env }, encoding: "utf8", timeout: 5000, windowsHide: true });
      expect(contender.status, contender.stderr).toBe(0);
      expect(contender.stdout).toContain("任务正在运行");
      return false;
    });
    const retry = store.claim("retry", state.id);
    expect(await store.run(retry, async () => true)).toBe(true);
    expect(store.describe(state.id)).toContain("已完成");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

it("handles early stdin closure under multi-megabyte input without crashing the parent", async () => {
  const result = await child("process.exit(7)", { stdinText: "x".repeat(8 * 1024 * 1024) });
  expect(result.exitCode).toBe(7);
  expect(result.aborted).toBe(false);
});

it("bounds the diagnostic tail and preserves split UTF-8, CRLF and final unterminated records", async () => {
  const lines: string[] = [];
  const result = await child(`
    const data = Buffer.from("中文\\r\\nlast");
    process.stdout.write(data.subarray(0, 1));
    process.stderr.write("e".repeat(1048576) + "END");
    setTimeout(() => process.stdout.write(data.subarray(1)), 20);
  `, { onLine: line => lines.push(line) });
  expect(lines).toEqual(["中文", "last"]);
  expect(result.stderr.length).toBeLessThanOrEqual(65536);
  expect(result.stderr.endsWith("END")).toBe(true);
});

it("aborts only the requested process and can immediately launch another one", async () => {
  const controller = new AbortController();
  const first = child("console.log('ready'); setTimeout(() => {}, 8000)", {
    signal: controller.signal, onLine: () => controller.abort(),
  });
  const sibling = child("setTimeout(() => console.log('ok'), 200)");
  expect((await first).aborted).toBe(true);
  expect((await sibling).exitCode).toBe(0);
  expect((await child("process.exit(0)")).exitCode).toBe(0);
}, 6000);

it("bounds 10,000 turns while preserving recent deltas, resume and reset", () => {
  const board = new SharedBlackboard(6000);
  for (let i = 1; i <= 10000; i++) board.recordTurn("codex", "turn-" + i, "x".repeat(4096));
  expect(board.getStats().totalTurns).toBe(10000);
  expect(board.getStats().approxChars).toBeLessThan(8500);
  expect(board.buildFullHandoff()).toContain("turn-10000");
  expect(board.buildDeltaHandoff("codex")).toBeUndefined();
  board.markSynced("agy");
  board.recordTurn("claude", "latest", "done");
  expect(board.buildDeltaHandoff("agy")).toContain("latest");
  expect(board.buildDeltaHandoff("agy")).not.toContain("turn-10000");
  board.clear();
  expect(board.getStats()).toEqual({ totalTurns: 0, approxChars: 0 });
});

it("protects late edits and locked worktrees in a repository with spaces and Chinese characters", () => {
  const cwd = mkdtempSync(join(tmpdir(), "中文 git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  try {
    git("init", "-q");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "base");
    const manager = new WorktreeManager(cwd);
    const lease = manager.createLease("api", "codex")!;
    const path = join(lease.path, "未提交.txt");
    writeFileSync(path, "late edit");
    expect(manager.removeLease(lease, true)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("late edit");
    git("worktree", "lock", lease.path);
    expect(manager.removeLease(lease, true)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("late edit");
    git("worktree", "unlock", lease.path);
    git("-C", lease.path, "add", "-A");
    git("-C", lease.path, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "save");
    expect(manager.removeLease(lease)).toBe(true);
    expect(git("show", lease.branchName + ":未提交.txt")).toBe("late edit");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);

it("keeps ignored files even for forced worktree cleanup and reports their names", () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa-ignored-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
  try {
    git("init", "-q");
    writeFileSync(join(cwd, ".gitignore"), ".env\nout/\n");
    git("add", ".gitignore");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
    const manager = new WorktreeManager(cwd);
    const sub = join(cwd, "sub");
    mkdirSync(sub);
    const scoped = new WorktreeManager(sub);
    expect(scoped.canUseWorktrees()).toBe(false);
    expect(scoped.createLease("unsafe", "codex")).toBeUndefined();
    expect(existsSync(join(sub, ".xagent"))).toBe(false);
    const lease = manager.createLease("ignored", "codex")!;
    writeFileSync(join(lease.path, ".env"), "private");
    mkdirSync(join(lease.path, "out"));
    writeFileSync(join(lease.path, "out", "file"), "artifact");
    expect(manager.finalizeLease(lease, "test").hasChanges).toBe(false);
    for (const force of [false, true]) {
      let reason = "";
      expect(manager.removeLease(lease, true, force, msg => { reason = msg; })).toBe(false);
      expect(reason).toContain(".env");
      expect(reason).toContain("out/");
      expect(reason).not.toContain("private");
      expect(readFileSync(join(lease.path, "out", "file"), "utf8")).toBe("artifact");
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 20000);

it("cancels a child and a grandchild that ignores SIGTERM", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa-abort-"));
  const controller = new AbortController();
  const grandchild = "process.on('SIGTERM',()=>{}); console.log('ready'); setTimeout(()=>require('fs').writeFileSync('late','bad'),1800)";
  try {
    const result = await child(`
      require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], {stdio:"inherit"});
      setInterval(()=>{},1000);
    `, { cwd, signal: controller.signal, onLine: () => controller.abort() });
    expect(result.aborted).toBe(true);
    await new Promise(done => setTimeout(done, 2000));
    expect(existsSync(join(cwd, "late"))).toBe(false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 12000);

it.skipIf(process.platform !== "win32")("passes Windows npm shim arguments literally without cmd expansion", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa 中文-"));
  try {
    const binary = join(cwd, "mock.cmd");
    writeFileSync(binary, '@echo off\r\n"%_prog%" "%dp0%\\mock.cjs" %*\r\n');
    writeFileSync(join(cwd, "mock.cjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
    const args = ['a & b | c', '%PATH%', 'a "quoted" value', '中文\nline', '^ < > !', ''];
    const lines: string[] = [];
    const result = await runJsonlSubprocess({ binary, args, cwd, onLine: line => lines.push(line) });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(lines[0])).toEqual(args);
    writeFileSync(binary, "@echo off");
    await expect(runJsonlSubprocess({ binary, args, cwd, onLine: () => {} })).rejects.toThrow("批处理");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("finishes after a CLI exits despite inherited pipes and drains its final record", async () => {
  const lines: string[] = [];
  const pending = child(`
    const bg = require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 4500)"], {stdio:"inherit"});
    bg.unref();
    process.stdout.write("trailing");
    process.exitCode = 3;
  `, { onLine: line => lines.push(line) });
  const result = await pending;
  expect(result.exitCode).toBe(3);
  expect(lines).toEqual(["trailing"]);
}, 3500);

it("recovers only its missing checkout and avoids project hooks on automatic commits", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa-lease-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.org");
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    git("add", ".");
    git("commit", "-qm", "init");
    writeFileSync(join(cwd, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const mgr = new WorktreeManager(cwd);
    const original = mgr.createLease("test", "claude")!;
    rmSync(original.path, { recursive: true, force: true });
    const restored = mgr.restoreLease(original.id, original.agent, original.baseSha);
    writeFileSync(join(restored.path, "file.txt"), "saved");
    const change = mgr.finalizeLease(restored, "auto");
    expect(change.error).toBeUndefined();
    let integration = "";
    const report = await mgr.integrate([change], async dir => {
      integration = dir;
      mkdirSync(join(dir, "node_modules"));
      writeFileSync(join(dir, "node_modules", "generated"), "x");
      return { ok: true, installedModules: modulesIdentity(dir), message: "ok" };
    });
    expect(report.ok).toBe(true);
    expect(existsSync(integration)).toBe(false);
    expect(git("show", original.branchName + ":file.txt")).toBe("saved");
    expect(git("config", "user.name").trim()).toBe("Test");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 20000);

it("admits just one concurrent claimant after interrupted task lock recovery", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "xa-race-"));
  try {
    const id = "0123456789ab";
    const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    for (const ext of [".lock", ".lock.recovery"]) writeFileSync(join(cwd, id + ext), String(dead.pid));
    const children = Array.from({ length: 4 }, () => spawn(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", `
        import { acquireTaskLock } from "./src/project-lock.ts";
        process.send("ready");
        process.once("message", () => {
          try {
            const release = acquireTaskLock(process.argv[1], process.argv[2]);
            process.once("message", () => { release(); process.disconnect(); });
            process.send("owner");
          } catch { process.send("busy"); process.disconnect(); }
        });
      `, cwd, id], { windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] }));
    const exits = children.map(p => new Promise(resolve => p.once("exit", resolve)));
    const messages = () => Promise.all(children.map(p => new Promise(resolve => p.once("message", resolve))));
    try {
      await messages();
      const states = messages();
      children.forEach(p => p.send("go"));
      expect((await states).filter(s => s === "owner")).toHaveLength(1);
    } finally {
      for (const p of children) if (p.connected) p.send("release", () => {});
      await Promise.all(exits);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 30000);
