import { TeamStore } from "../src/orchestrator/team-state.js";
import "./task-env.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { XAgentConfig } from "../src/config.js";
import { OrchestratorEngine } from "../src/orchestrator/engine.js";
import {
  extractTeamVerdict,
  issuesToFix,
  renderTeamVerdict,
  teamVerifyJsonSchema,
} from "../src/orchestrator/team-verify.js";
import type { AgentId, ProviderAdapter, RunTurnOptions, RunTurnResult, TeamSubtask } from "../src/types.js";

function mockProvider(id: AgentId, responder: (opts: RunTurnOptions) => string): ProviderAdapter {
  return {
    id,
    async checkHealth() {
      return { agent: id, available: true, backend: `mock-${id}`, readyMessage: "ready" };
    },
    async runTurn(options: RunTurnOptions): Promise<RunTurnResult> {
      return { agent: id, ok: true, text: responder(options), thinking: "", toolCalls: [], durationMs: 1 };
    },
    async resetSession() {},
    getSessionId: () => undefined,
    getModel: () => undefined,
    setModel() {},
    getEffort: () => undefined,
    setEffort() {},
  };
}

function config(overrides: Partial<XAgentConfig> = {}): XAgentConfig {
  return {
    defaultAgent: "claude",
    defaultMode: "write",
    useWorktreeForTeam: true,
    enableSubagents: false,
    maxContextHandoffChars: 4000,
    teamFixRounds: 1,
    binaries: {},
    models: {},
    efforts: {},
    ...overrides,
  } as XAgentConfig;
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "xagent-teamfix-"));
  tempDirs.push(repo);
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "user.email", "test@example.com");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return repo;
}

const SUBTASKS: TeamSubtask[] = [
  { id: "api", title: "API", assignee: "codex", prompt: "write api", filesHint: ["src/api.ts"] },
  { id: "docs", title: "Docs", assignee: "agy", prompt: "write docs", filesHint: ["README.md"] },
];

const issue = (over: Record<string, string> = {}) => ({
  subtask: "api",
  severity: "must_fix",
  file: "api.ts",
  title: "missing check",
  detail: "x can be negative",
  fix: "throw on negative x",
  ...over,
});

const verdictJson = (issues: unknown[]) =>
  JSON.stringify({ summary: "checked", issues, notes: "merge api first" });

describe("team verdict", () => {
  it("parses the verdict from text, routes unknown subtasks by file and keeps optional issues out of fixes", () => {
    const text =
      "Here:\n```json\n" +
      verdictJson([
        issue(),
        issue({ subtask: "step-9", file: "./README.md", severity: "should_fix", title: "typo" }),
        issue({ subtask: "docs", severity: "optional", title: "wording" }),
      ]) +
      "\n```";
    const verdict = extractTeamVerdict(undefined, text, SUBTASKS)!;
    expect(verdict.issues.map((i) => i.subtask)).toEqual(["api", "docs", "docs"]);
    expect(issuesToFix(verdict).map((i) => i.title)).toEqual(["missing check", "typo"]);

    const shown = renderTeamVerdict(verdict, SUBTASKS);
    expect(shown).toContain("验收结论：需要修复（必须修复 1 · 建议修复 1 · 可选 1）");
    expect(shown).toContain("[必须修复] [api · Codex] api.ts — missing check");
    expect(shown).toContain("可选改进：");
    expect(shown).toContain("merge api first");
  });

  it("says pass when nothing needs fixing, and rejects malformed answers", () => {
    const pass = extractTeamVerdict({ summary: "ok", issues: [issue({ severity: "optional" })], notes: "" }, "", SUBTASKS)!;
    expect(renderTeamVerdict(pass, SUBTASKS)).toMatch(/^验收结论：通过（可选 1）/);
    expect(extractTeamVerdict(undefined, "VERIFIED", SUBTASKS)).toBeUndefined();
    expect(extractTeamVerdict({ summary: "x", issues: [{ severity: "bad" }] }, "", SUBTASKS)).toBeUndefined();
  });

  it("offers the CLIs a strict schema limited to the plan's subtask ids", () => {
    const schema = teamVerifyJsonSchema(["api", "docs"]) as any;
    expect(schema.required).toEqual(["summary", "issues", "notes"]);
    expect(schema.properties.issues.items.properties.subtask.enum).toEqual(["api", "docs"]);
    expect(schema.properties.issues.items.additionalProperties).toBe(false);
  });
});

describe("/team fix round", () => {
  const plan = { summary: "s", subtasks: SUBTASKS };

  it("refuses a rewritten task branch instead of trusting the cached reply", async () => {
    const cwd = makeRepo();
    let writes = 0;
    const start = () => new OrchestratorEngine({
      cwd, config: config(),
      providers: {
        claude: mockProvider("claude", o => o.prompt.startsWith("原始需求")
          ? "invalid verdict" : JSON.stringify({ subtasks: [SUBTASKS[0]] })),
        codex: mockProvider("codex", o => {
          writes++;
          writeFileSync(join(o.cwd, "api.ts"), "saved");
          return "done";
        }),
        agy: mockProvider("agy", () => "unused"),
      },
    });
    expect(await start().runTeamWorkflow("rewritten")).toBe(false);
    const branch = git(cwd, "branch", "--list", "xagent/api-*").trim();
    const id = start().listTeamTasks().slice(0, 12);
    expect(start().listTeamTasks(id)).toContain(branch);
    git(cwd, "branch", "-m", branch, "preserved");
    git(cwd, "branch", branch, "HEAD");
    const notes: string[] = [];
    expect(await start().resumeTeamWorkflow("resume", id, { onSystemNote: n => notes.push(n) })).toBe(false);
    expect(notes.join("\n")).toContain("无法安全恢复");
    expect(writes).toBe(1);
    expect(git(cwd, "show", "preserved:api.ts")).toBe("saved");
  }, 30000);

  it("recovers a dead process lock and uncommitted worktree from a hard exit", async () => {
    const cwd = makeRepo();
    const crash = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { TeamStore } from "./src/orchestrator/team-state.ts";
      import { WorktreeManager } from "./src/orchestrator/worktree.ts";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const cwd = process.argv[1];
      const store = new TeamStore(cwd);
      const state = store.create("hard exit", true);
      await store.run(state, async () => {
        const lease = new WorktreeManager(cwd).createLease("api", "codex");
        state.plan = { subtasks: [${JSON.stringify(SUBTASKS[0])}] };
        state.phase = "开发";
        state.branches.push({ sub: "api", id: lease.id, baseSha: lease.baseSha });
        state.started.push("exec:api");
        store.save(state);
        writeFileSync(join(lease.path, "draft.txt"), "unsaved");
        process.exit(42);
      });
    `, cwd], { encoding: "utf8", env: { ...process.env } });
    expect(crash.status, crash.stderr).toBe(42);
    let draft = "";
    const engine = new OrchestratorEngine({
      cwd, config: config(),
      providers: {
        claude: mockProvider("claude", () => verdictJson([])),
        codex: mockProvider("codex", o => (draft = readFileSync(join(o.cwd, "draft.txt"), "utf8"))),
        agy: mockProvider("agy", () => "unused"),
      },
    });
    expect(engine.listTeamTasks()).toContain("已中断");
    expect(await engine.resumeTeamWorkflow("resume")).toBe(true);
    expect(draft).toBe("unsaved");
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
  }, 30000);

  it("restores committed partial work after restart and skips the plan and successful sibling", async () => {
    const cwd = makeRepo();
    let plans = 0, api = 0, docs = 0;
    let path = "";
    const messages: string[] = [];
    const callbacks = { onSystemNote: (s: string) => messages.push(s) };
    const start = () => new OrchestratorEngine({
      cwd, config: config(),
      providers: {
        claude: mockProvider("claude", o => o.prompt.startsWith("原始需求")
          ? verdictJson([]) : (plans++, JSON.stringify(plan))),
        codex: mockProvider("codex", o => {
          api++;
          writeFileSync(join(o.cwd, "api.ts"), "api");
          return "done";
        }),
        agy: mockProvider("agy", o => {
          docs++;
          if (docs === 1) {
            path = o.cwd;
            writeFileSync(join(path, "draft.txt"), "partial");
            throw new Error("offline");
          }
          expect(o.cwd).toBe(path);
          expect(readFileSync(join(path, "draft.txt"), "utf8")).toBe("partial");
          expect(o.prompt).toContain("断点恢复");
          writeFileSync(join(path, "draft.txt"), "done");
          return "done";
        }),
      },
    });
    expect(await start().runTeamWorkflow("resume demo", callbacks)).toBe(false);
    const listing = start().listTeamTasks();
    expect(listing).toContain("未通过 · 开发 1/2");
    const id = listing.slice(0, 12);
    expect(await start().resumeTeamWorkflow("retry", id, callbacks), messages.join("\n")).toBe(true);
    expect([plans, api, docs]).toEqual([1, 1, 2]);
    expect(start().listTeamTasks()).toContain("已完成");
    expect(await start().resumeTeamWorkflow("resume", id)).toBe(false);
    expect(git(cwd, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  }, 30000);

  it("resumes an interrupted fix and rejects a different isolation mode or read-only session", async () => {
    const cwd = makeRepo();
    const controller = new AbortController();
    let reviews = 0, writes = 0, fixes = 0;
    const start = (over: Partial<XAgentConfig> = {}) => new OrchestratorEngine({
      cwd, config: config({ useWorktreeForTeam: false, ...over }),
      providers: {
        claude: mockProvider("claude", o => o.prompt.startsWith("原始需求")
          ? verdictJson(++reviews === 1 ? [issue()] : []) : JSON.stringify(plan)),
        codex: mockProvider("codex", o => {
          writes++;
          if (o.prompt.includes("missing check") && ++fixes === 1) controller.abort();
          return "done";
        }),
        agy: mockProvider("agy", () => (writes++, "done")),
      },
    });
    expect(await start().runTeamWorkflow("fix", {}, controller.signal)).toBe(false);
    expect(start().listTeamTasks()).toContain("已中断 · 修复");
    expect(await start().resumeTeamWorkflow("retry")).toBe(false);
    expect(await start({ defaultMode: "readonly" }).resumeTeamWorkflow("resume")).toBe(false);
    expect(await start({ useWorktreeForTeam: true }).resumeTeamWorkflow("resume")).toBe(false);
    // Older versions could interrupt a repair of an unconfirmed development write.
    const store=new TeamStore(cwd);
    const state=store.list().tasks[0];
    delete state.replies["exec:api"];
    store.save(state);
    const before = [reviews,writes,fixes];
    expect(await start({budget:{fixes:0}}).resumeTeamWorkflow("resume")).toBe(false);
    expect([reviews,writes,fixes]).toEqual(before);
    expect(await start().resumeTeamWorkflow("resume")).toBe(true);
    expect([reviews, writes, fixes]).toEqual([2, 4, 2]);
  }, 30000);

  it("hands must-fix issues back to the subtask's agent on its branch, then re-verifies", async () => {
    const repo = makeRepo();
    const verifyPrompts: string[] = [];
    const codexPrompts: string[] = [];
    const contexts: string[] = [];
    const engine = new OrchestratorEngine({
      cwd: repo,
      config: config(),
      providers: {
        // Claude plans, and reviews: it is the first agent that is not the main coder (Codex).
        claude: mockProvider("claude", (o) => {
          if (!o.prompt.startsWith("原始需求")) return "```json\n" + JSON.stringify(plan) + "\n```";
          verifyPrompts.push(o.prompt);
          return verdictJson(verifyPrompts.length === 1 ? [issue()] : []);
        }),
        codex: mockProvider("codex", (o) => {
          codexPrompts.push(o.prompt);
          contexts.push(o.systemContext ?? "");
          writeFileSync(
            join(o.cwd, "api.ts"),
            o.prompt.includes("missing check") ? "export const API = 1; // FIX_MARKER\n" : "export const API = 1;\n"
          );
          return "done";
        }),
        agy: mockProvider("agy", (o) => {
          writeFileSync(join(o.cwd, "DOCS.md"), "docs\n");
          return "docs done";
        }),
      },
    });

    const notes: string[] = [];
    const results: Array<{ tag?: string; text: string }> = [];
    engine.memory.command("add preference 保留导出签名");
    const passed = await engine.runTeamWorkflow("build it", {
      onSystemNote: (n) => notes.push(n),
      onAgentResult: (r, tag) => results.push({ tag, text: r.text }),
    });
    expect(passed, notes.join("\n")).toBe(true);

    // Codex wrote the subtask, then fixed exactly the reported issue.
    expect(codexPrompts).toHaveLength(2);
    expect(contexts.filter(c => c.includes("保留导出签名"))).toHaveLength(2);
    expect(engine.memory.command("list").text).toContain("待确认 · 经验");
    expect(engine.memory.context("api")).not.toContain("throw on negative x");
    expect(codexPrompts[1]).toContain("missing check");
    expect(codexPrompts[1]).toContain("throw on negative x");
    expect(notes.join("\n")).toContain("[修复 1/1] 验收指出 1 个需要修复的问题");

    // The re-check sees the fixed diff and the list of issues to confirm.
    expect(verifyPrompts).toHaveLength(2);
    expect(verifyPrompts.every((prompt) => prompt.includes("试合并成功"))).toBe(true);
    expect(verifyPrompts[1]).toContain("FIX_MARKER");
    expect(verifyPrompts[1]).toContain("这是修复后的复验");
    expect(results.filter((r) => r.tag === "team-verify").map((r) => r.text.split("\n")[0])).toEqual([
      "验收结论：需要修复（必须修复 1）",
      "验收结论：通过",
    ]);

    // The fix is a second commit on the subtask's branch; worktrees are still cleaned up.
    const apiBranch = git(repo, "branch", "--list", "xagent/api-*").replace(/^[*+ ]+/, "");
    expect(git(repo, "log", "--format=%s", `HEAD..${apiBranch}`, "--").split("\n")).toEqual([
      "xagent team fix: API",
      "xagent team: API",
    ]);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  }, 30000);

  it("reports instead of fixing when teamFixRounds is 0, also when running in the workspace", async () => {
    const repo = makeRepo();
    let fixCalls = 0;
    const engine = new OrchestratorEngine({
      cwd: repo,
      config: config({ teamFixRounds: 0, useWorktreeForTeam: false }),
      providers: {
        claude: mockProvider("claude", (o) =>
          o.prompt.startsWith("原始需求") ? verdictJson([issue()]) : "```json\n" + JSON.stringify(plan) + "\n```"
        ),
        codex: mockProvider("codex", (o) => (o.prompt.includes("交叉验收发现") && fixCalls++, "done")),
        agy: mockProvider("agy", () => "docs done"),
      },
    });
    const notes: string[] = [];
    await engine.runTeamWorkflow("build it", { onSystemNote: (n) => notes.push(n) });
    expect(fixCalls).toBe(0);
    expect(notes.join("\n")).toContain("自动修复已关闭（teamFixRounds = 0）");
  });

  it("stops after the configured rounds and says what is left", async () => {
    const repo = makeRepo();
    let verifies = 0;
    let fixes = 0;
    const engine = new OrchestratorEngine({
      cwd: repo,
      config: config({ useWorktreeForTeam: false }),
      providers: {
        claude: mockProvider("claude", (o) =>
          o.prompt.startsWith("原始需求")
            ? (verifies++, verdictJson([issue()]))
            : "```json\n" + JSON.stringify(plan) + "\n```"
        ),
        codex: mockProvider("codex", (o) => (o.prompt.includes("交叉验收发现") && fixes++, "done")),
        agy: mockProvider("agy", () => "docs done"),
      },
    });
    const notes: string[] = [];
    await engine.runTeamWorkflow("build it", { onSystemNote: (n) => notes.push(n) });
    expect(fixes).toBe(1);
    expect(verifies).toBe(2);
    expect(notes.join("\n")).toContain("已自动修复 1 轮，复验仍指出 1 个需要修复的问题");
  });
});

it("reads a verdict containing fenced examples inside a JSON string", () => {
  const summary = "example ```js\ncode\n```";
  const payload = JSON.stringify({ summary, issues: [] });
  expect(extractTeamVerdict(undefined, payload, SUBTASKS)?.summary).toBe(summary);
});

it("prefers the most specific directory hint when a verifier reports an unknown owner", () => {
  const targets = SUBTASKS.map((s, i) => ({ ...s, filesHint: i ? ["src/ui/"] : ["src"] }));
  const report = extractTeamVerdict(undefined, verdictJson([issue({ subtask: "unknown", file: "src/ui/App.tsx" })]), targets);
  expect(report?.issues[0].subtask).toBe(targets[1].id);
});
