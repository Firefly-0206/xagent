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
  const local = (...args) => spawnSync(process.execPath,
    [join(cwd, "node_modules", name, "bin", "xagent.js"), ...args], {
      cwd, encoding: "utf8", timeout: 20000, windowsHide: true,
      env: { ...process.env, HOME: temp, USERPROFILE: temp },
    });
  const invalid = (args, expected) => {
    const result = local(...args);
    assert.equal(result.status, 2, result.error?.message || result.stderr);
    assert.match(result.stderr, expected);
  };
  invalid(["ask", "--mode", "readoly"], /--mode/);
  assert.match(local("trust").stdout, /未信任/);
  assert.equal(local("trust", "allow").status, 0);
  assert.match(local("trust").stdout, /已信任/);
  assert.equal(local("trust", "revoke").status, 0);
  assert.match(local("trust").stdout, /未信任/);
  writeFileSync(join(cwd, ".xagent.json"), '{"defaultMode":"readoly"}');
  invalid(["scheduler"], /defaultMode/);
  assert.equal(run("--version"), version);
  const hash = createHash("sha256").update(readFileSync(tar)).digest("hex");
  mkdirSync(out, { recursive: true });
  copyFileSync(tar, join(out, pkg.filename));
  writeFileSync(join(out, "SHA256SUMS"), hash + "  " + pkg.filename + "\n");
  console.log("Installed CLI passed:", pkg.filename, hash);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
