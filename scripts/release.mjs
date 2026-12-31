import { checkQueueRecovery } from "./queue-regression.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const { name, version } = read("package.json");
const lock = read("package-lock.json");
assert.match(version, /^\d+\.\d+\.\d+$/);
for (const entry of [lock, lock.packages[""]]) {
  assert.equal(entry.name, name);
  assert.equal(entry.version, version);
}
if (process.env.GITHUB_REF_TYPE === "tag") assert.equal(process.env.GITHUB_REF_NAME, "v" + version);
assert.ok(readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/).includes("## v" + version));
assert.ok(!readFileSync("bin/xagent.js", "utf8").split("\n")[0].includes("\r"), "Use LF for the CLI shebang");

const temp = mkdtempSync(join(tmpdir(), "xagent 安装 "));
const out = resolve("dist/release");
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  encoding: "utf8", windowsHide: true, timeout: 240000,
});
try {
  const [pkg] = JSON.parse(npm("pack", "--json", "--ignore-scripts", "--pack-destination", temp));
  const expected = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "docs/release.md",
    "docs/stability.md", "bin/xagent.js", ".xagent.example.json", "bridges/antigravity_bridge.py"];
  for (const file of readdirSync("src", { recursive: true })) {
    if (/\.tsx?$/.test(file) && !file.endsWith(".d.ts")) {
      expected.push("dist/" + file.replaceAll("\\", "/").replace(/\.tsx?$/, ".js"));
    }
  }
  assert.deepEqual(pkg.files.map(f => f.path).sort(), expected.sort(), "Unexpected or missing package files");
  const tar = join(temp, pkg.filename);
  const cwd = join(temp, "consumer");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  npm("install", "--prefix", cwd, "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--prefer-offline", tar);
  const windows = process.platform === "win32";
  const run = flag => execFileSync(windows ? "cmd.exe" : "./node_modules/.bin/xagent",
    windows ? ["/d", "/c", "node_modules\\.bin\\xagent.cmd", flag] : [flag],
    { cwd, encoding: "utf8", timeout: 20000, windowsHide: true }).trim();
  assert.equal(run("--version"), version);
  assert.equal(run("-v"), version);
  assert.ok(run("--help").includes("XAgent CLI v" + version));
  // Exercise the installed entry point without reading user settings or calling an agent.
  const withInput = (input, ...args) => spawnSync(process.execPath,
    [join(cwd, "node_modules", name, "bin", "xagent.js"), ...args], {
      cwd, input, encoding: "utf8", timeout: 20000, windowsHide: true,
      env: { ...process.env, HOME: temp, USERPROFILE: temp },
    });
  const local = (...args) => withInput("", ...args);
  const invalid = (args, expected) => {
    const result = local(...args);
    assert.equal(result.status, 2, result.error?.message || result.stderr);
    assert.match(result.stderr, expected);
  };
  invalid(["queue","budget","calls","abc"],/参数/);
  invalid(["plan","assign"],/参数/);
  invalid(["ask", "--mode", "readoly"], /--mode/);
  assert.equal(JSON.parse(local("ask", "--json").stdout).ok, false);
  assert.match(local("undo", "list").stdout, /没有可用/);
  for (const args of [["merge"], ["merge","--bad"], ["merge","abc","--confirm"],["memory","unknown"],["memory","clear"]]) {
    assert.equal(local(...args).status,2,args.join(" "));
  }
  assert.match(local("queue","add","smoke").stdout,/pending/);
  assert.match(local("queue","list").stdout,/smoke/);
  assert.match(local("review","--history").stdout,/暂无审查/);
  assert.match(local("fix","--preview").stdout,/没有匹配/);
  assert.match(local("plan", "list").stdout, /plan show/);
  assert.notEqual(local("merge", "0123456789ab", "--preview").status, 0);
  assert.match(local("team", "clean").stdout, /没有可安全清理/);
  // The executable only echoes stdin as a Claude result. Never use a real provider here.
  const fixture = join(temp, "echo.cjs");
  writeFileSync(fixture, `#!/usr/bin/env node
const result = require("node:fs").readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "result", result }));
`, { mode: 0o755 });
  const shim = join(temp, "echo.cmd");
  if (windows) writeFileSync(shim, '"%~dp0echo.cjs" %*');
  mkdirSync(join(temp, ".xagent"), { recursive: true });
  writeFileSync(join(temp, ".xagent", "config.json"), JSON.stringify({
    binaries: { claude: windows ? shim : fixture }, defaultMode: "readonly",
  }));
  const preview = local("auto", "--preview", "实现前后端登录");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /auto → team/);
  assert.match(local("auto", "--preview", "请勿修改文件").stdout, /只读/);
  assert.equal(local("tasks", "0123456789ab").status, 1);
  assert.equal(local("tasks").status, 0);
  const denied = local("auto", "修复登录");
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /只读/);
  const piped = withInput("中文\n--allow-once", "ask", "-a", "claude", "--json", "--stdin", "解释");
  assert.equal(piped.status, 0, piped.stderr || piped.stdout);
  // Project memory may prepend a context block to the actual question.
  assert.ok(JSON.parse(piped.stdout).text.trimEnd().endsWith("解释\n\n中文\n--allow-once"));
  const implicit = withInput("多行\n问题", "ask", "--json", "-a", "claude");
  assert.equal(implicit.status, 0, implicit.stderr || implicit.stdout);
  assert.ok(JSON.parse(implicit.stdout).text.trimEnd().endsWith("多行\n问题"));
  // Persist in the disposable home, then verify across independent CLI processes.
  const roster = local("agents", "only", "codex", "agy");
  assert.equal(roster.status, 0, roster.stderr);
  assert.match(local("agents", "list").stdout, /codex（主控）/);
  const teamPreview = local("team", "--preview", "--agents", "codex,agy", "--max-calls", "1", "前端界面，以及后端测试");
  assert.equal(teamPreview.status, 0, teamPreview.stderr);
  assert.match(teamPreview.stdout, /预计超出调用上限/);
  assert.doesNotMatch(teamPreview.stdout, /claude/i);
  assert.match(local("budget").stdout, /balanced/);
  assert.match(local("usage", "project").stdout, /用量/);
  const blocked = local("ask", "-a", "claude", "--json", "blocked");
  assert.equal(blocked.status, 1);
  assert.match(JSON.parse(blocked.stdout).error, /禁用/);
  const catalog = local("models", "list").stdout;
  assert.match(catalog, /gpt-6\.3-astra/);
  assert.match(catalog, /gemini-helium/);
  assert.doesNotMatch(catalog, /^claude\s/m);
  assert.match(local("trust").stdout, /未信任/);
  assert.equal(local("trust", "allow").status, 0);
  assert.match(local("trust").stdout, /已信任/);
  assert.equal(local("trust", "revoke").status, 0);
  assert.match(local("trust").stdout, /未信任/);
  writeFileSync(join(cwd, ".xagent.json"), '{"defaultMode":"readoly"}');
  invalid(["scheduler"], /defaultMode/);
  assert.equal(run("--version"), version);
  checkQueueRecovery(temp,join(cwd,"node_modules",name,"bin","xagent.js"));
  const hash = createHash("sha256").update(readFileSync(tar)).digest("hex");
  mkdirSync(out, { recursive: true });
  copyFileSync(tar, join(out, pkg.filename));
  writeFileSync(join(out, "SHA256SUMS"), hash + "  " + pkg.filename + "\n");
  console.log("Installed CLI passed:", pkg.filename, hash);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
