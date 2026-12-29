// Uses synthetic events and temporary Git repositories only. No model calls or credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectMemory } from "../dist/orchestrator/project-memory.js";
import { SharedBlackboard } from "../dist/orchestrator/blackboard.js";
import { OrchestratorEngine } from "../dist/orchestrator/engine.js";
import { runJsonlSubprocess } from "../dist/providers/subprocess.js";

const start = Date.now();
const board = new SharedBlackboard(6000);
function heap() {
  global.gc();
  return process.memoryUsage().heapUsed;
}
const before = heap();
const agents = ["claude", "codex", "agy"];
for (let i = 0; i < 100000; i++) {
  board.recordTurn(agents[i % 3], "任务 " + i, "x".repeat(4096) + i);
  if (i % 10 === 0) assert.ok(board.buildFullHandoff().length < 6100);
}
assert.ok(board.buildFullHandoff().includes("任务 99999"));
assert.ok(board.getStats().approxChars < 8500);
const delta = heap() - before;
assert.ok(delta < 16 * 1024 ** 2, "blackboard retained more than 16 MiB");
console.log(process.version, "100000 turns, blackboard heap delta (MiB)", (delta / 1024 ** 2).toFixed(2));

const root = mkdtempSync(join(tmpdir(), "xa-压力 "));
process.env.XAGENT_TASKS_DIR = join(root, ".xagent", "tasks");
process.env.XAGENT_MEMORY_DIR = join(root, ".xagent", "memory");
delete process.env.XAGENT_TEAM_CHECKS;
try {
  // Compare the same 20 prompts with full vs incremental context. No inference or token estimation.
  const memory = new ProjectMemory(root);
  assert.ok(memory.command("add preference 在修改任务时保留用户已经完成的工作，并为每个新行为增加测试。").ok);
  let full = 0, sent = 0;
  for (let i = 0; i < 20; i++) {
    const session = "mock-" + Math.floor(i / 5);
    const prompt = "请解释当前模块中第 " + i + " 个函数的目标、输入参数以及调用方应当处理的异常。";
    const turn = memory.prepare({ prompt, mode:"readonly", cwd:root }, "codex",session);
    full += prompt.length + turn.options.newSessionContext.length;
    sent += prompt.length + (turn.options.systemContext?.length ?? 0);
    turn.commit(session);
  }
  assert.ok(sent < full);
  console.log("20 prompts, 4 sessions, prompt + memory chars:", full, "->", sent);

  const child = `
    const key = process.argv[1];
    for (let i = 0; i < 1000; i++) console.log(JSON.stringify({ key, i, text: "多端并发" }));
    process.stderr.write("z".repeat(128 * 1024) + "END");
  `;
  for (let batch = 0; batch < 20; batch++) {
    await Promise.all(agents.map(async agent => {
      const key = batch + "-" + agent;
      let count = 0;
      const result = await runJsonlSubprocess({
        binary: process.execPath, args: ["-e", child, key], cwd: root,
        onLine(line) {
          const row = JSON.parse(line);
          assert.equal(row.key, key);
          assert.equal(row.i, count++);
          assert.equal(row.text, "多端并发");
        },
      });
      assert.equal(result.exitCode, 0);
      assert.equal(count, 1000);
      assert.equal(result.stderr.length, 65536);
      assert.ok(result.stderr.endsWith("END"));
    }));
  }
  console.log("60 child processes, 60000 ordered records, 3 concurrent streams");

  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  git("init", "-q");
  git("config", "user.name", "XAgent Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(root, "original.txt"), "base");
  git("add", "original.txt");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(root, "original.txt"), "uncommitted");
  const plan = { subtasks: agents.map((assignee, i) => ({
    assignee, id: "job-" + i, title: "任务 " + i, prompt: "work " + i,
  })) };
  let active = 0, peak = 0;
  const providers = Object.fromEntries(agents.map(agent => [agent, {
    id: agent, getModel: () => undefined, checkHealth: async () => ({ agent, available: true }),
    async runTurn({ cwd, mode, prompt }) {
      let text;
      if (mode === "write") {
        assert.notEqual(cwd, root);
        peak = Math.max(peak, ++active);
        await delay(30);
        writeFileSync(join(cwd, agent + ".txt"), "marker-" + agent);
        active--;
        text = "done";
      } else if (prompt.startsWith("原始需求")) {
        for (const id of agents) assert.ok(prompt.includes("marker-" + id));
        text = JSON.stringify({ summary: "ok", issues: [], notes: "" });
      } else text = JSON.stringify(plan);
      return { agent, ok: true, text, toolCalls: [], durationMs: 1, thinking: "" };
    },
  }]));
  const config = { defaultAgent: "claude", defaultMode: "write", useWorktreeForTeam: true, enableSubagents: false };
  const engine = new OrchestratorEngine({ cwd: root, config, providers });
  for (let i = 0; i < 3; i++) {
    const notes = [];
    const ok = await engine.runTeamWorkflow("local stress " + i, { onSystemNote: n => notes.push(n) });
    assert.ok(ok, notes.join("\n"));
    assert.equal(git("worktree", "list").split("\n").length, 1);
    assert.equal(git("branch", "--list", "xagent/*").split("\n").length, (i + 1) * 3);
    assert.equal(git("rev-parse", "HEAD"), base);
    assert.equal(readFileSync(join(root, "original.txt"), "utf8"), "uncommitted");
  }
  assert.equal(peak, 3);
  console.log("3 team cycles, 9 preserved branches, no extra worktrees, original HEAD and edits intact");
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("PASS", ((Date.now() - start) / 1000).toFixed(1) + "s");
