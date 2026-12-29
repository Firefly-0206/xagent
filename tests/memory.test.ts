import "./task-env.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectMemory } from "../src/orchestrator/project-memory.js";

let root: string;
let memory: ProjectMemory;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "xagent-memory-"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"));
  memory = new ProjectMemory(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function add(text: string) {
  const result = memory.command("add " + text);
  expect(result.ok, result.text).toBe(true);
  return result.text.slice(-10);
}

it("shares notes with repository subdirectories, isolates nested repositories and persists changes", () => {
  const id = add("preference 默认使用中文回复");
  const next = new ProjectMemory(join(root, "src"));
  expect(next.context("hello")).toContain("默认使用中文回复");
  expect(next.command("edit " + id + " 使用简体中文").ok).toBe(true);
  expect(memory.context("hello")).toContain("使用简体中文");
  expect(memory.context("hello")).not.toContain("默认使用中文回复");
  mkdirSync(join(root, "src", ".git"));
  expect(new ProjectMemory(join(root, "src")).context("hello")).not.toContain("使用简体中文");
  expect(next.command("forget " + id).ok).toBe(true);
  expect(memory.context("hello")).not.toContain("使用简体中文");
});

it("reads only known project markers and never includes manifest commands", () => {
  const manifest = join(root, "package.json");
  writeFileSync(manifest, JSON.stringify({ scripts: { test: "print-private-value" }, dependencies: { react: "19" } }));
  const result = memory.context("hello");
  expect(result).toContain("react");
  expect(result).toContain("脚本：test");
  expect(result).not.toContain("private-value");
  writeFileSync(manifest, "{}");
  expect(memory.context("hello")).not.toContain("react");
});

it("rejects suspected secrets, suppresses duplicates and requires explicit bulk deletion", () => {
  expect(memory.command("add api_key=private-value").ok).toBe(false);
  expect(memory.command("add " + "x".repeat(601)).ok).toBe(false);
  const id = add("decision 统一使用 SQLite");
  expect(add("decision 统一使用 SQLite")).toBe(id);
  expect(memory.command("clear").ok).toBe(false);
  expect(memory.command("forget ../x").ok).toBe(false);
  expect(memory.command("search sqlite").text).toContain(id);
  expect(memory.command("clear --confirm").ok).toBe(true);
  expect(memory.command("list").text).not.toContain(id);
});

it("ranks relevant Chinese lessons within the budget and preserves both handoff variants", () => {
  add("pitfall 缓存失效时要合并并发请求");
  add("pitfall 支付事务需要校验签名");
  for (let i = 0; i < 12; i++) add("note " + i + "x".repeat(399));
  const prompt = "怎么处理缓存失效？";
  const preview = memory.command("preview " + prompt).text;
  expect(preview).toContain("合并并发请求");
  expect(preview).not.toContain("校验签名");
  expect(preview.length).toBeLessThan(1800);
  const turn = memory.withContext({ prompt, cwd: root, mode: "readonly", systemContext: "delta", newSessionContext: "full" });
  expect(turn.prompt).toBe(prompt);
  expect(turn.systemContext).toBe(preview + "\n\ndelta");
  expect(turn.newSessionContext).toBe(preview + "\n\nfull");
});

it("keeps generated suggestions private until accepted and respects a persistent off switch", () => {
  const issue = { subtask: "api", severity: "must_fix" as const, title: "retry budget", file: "api.ts", detail: "not saved", fix: "limit attempts" };
  expect(memory.suggest([issue, issue])).toBe(1);
  expect(memory.context("retry")).not.toContain("limit attempts");
  const id = memory.command("list").text.match(/([a-f0-9]{10}) \[待确认/)![1];
  expect(memory.command("accept " + id).ok).toBe(true);
  expect(memory.context("retry")).toContain("limit attempts");
  memory.command("off");
  expect(new ProjectMemory(root).context("retry")).toBe("");
  expect(memory.suggest([{ ...issue, title: "new" }])).toBe(0);
  memory.command("on");
  expect(memory.context("retry")).toContain("limit attempts");
});

it("skips corrupted entries without losing the remaining history", () => {
  add("preference 忽略空行");
  const home = process.env.XAGENT_MEMORY_DIR!;
  // Locate this test's project using its unique ID rather than relying on directory order.
  const id = add("note 保留这条");
  const project = readdirSync(home).find(k => readdirSync(join(home, k)).includes(id + ".json"))!;
  writeFileSync(join(home, project, "0000000000.json"), "{");
  expect(memory.command("list").text).toContain("已忽略异常记录");
  expect(memory.context("check")).toContain("保留这条");
});

it("rejects unsupported mutation flags and duplicate edits", () => {
  const id = add("important");
  const other = add("different");
  for (const cmd of ["forget " + id + " --dry-run", "accept " + id + " extra", "off extra", "on --all",
    "edit " + other + " important"]) expect(memory.command(cmd).ok).toBe(false);
  expect(memory.command("list").text).toContain("important");
  expect(memory.command("list").text).toContain("different");
});

it("only acknowledges delivered memory and invalidates deleted items", () => {
  const id = add("preference prefer typed interfaces");
  const turn = (session = "A") => memory.prepare({ prompt:"hello", cwd:root, mode:"readonly" }, "codex",session);
  expect(turn().options.systemContext).toContain("typed interfaces");
  const retry = turn();
  expect(retry.options.systemContext).toContain("typed interfaces");
  retry.commit("A");
  expect(turn().options.systemContext).toBeUndefined();
  expect(turn().options.newSessionContext).toContain("typed interfaces");
  expect(turn("B").options.systemContext).toContain("typed interfaces");
  memory.command("forget " + id);
  expect(turn().options.systemContext).toContain(id);
});
