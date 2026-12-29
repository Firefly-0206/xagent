import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, saveUserPreferences } from "../src/config.js";

const paths = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => paths.home,
}));

let globalFile: string;
let projectFile: string;
beforeEach(() => {
  paths.home = mkdtempSync(join(tmpdir(), "xagent-config-"));
  mkdirSync(join(paths.home, ".xagent"));
  globalFile = join(paths.home, ".xagent", "config.json");
  projectFile = join(paths.home, ".xagent.json");
});
afterEach(() => rmSync(paths.home, { recursive: true, force: true }));

it("loads the shipped example and supports BOM, per-agent overrides and preference removal", () => {
  writeFileSync(globalFile, readFileSync(".xagent.example.json"));
  expect(loadConfig(paths.home).defaultAgent).toBe("claude");
  saveUserPreferences({ models: { claude: "a", agy: "b" }, efforts: { codex: "max" } });
  writeFileSync(projectFile, '\uFEFF{"defaultMode":"readonly","models":{"agy":"c"}}');
  expect(loadConfig(paths.home)).toMatchObject({
    defaultMode: "readonly", models: { claude: "a", agy: "c" }, efforts: { codex: "max" },
  });
  saveUserPreferences({ models: { claude: undefined } });
  expect(loadConfig(paths.home).models).toEqual({ agy: "c" });
});

it.each([
  ["defaultMode", "readony"], ["defaultAgent", "missing"], ["defaultMod", "readonly"],
  ["useWorktreeForTeam", "false"], ["enableSubagents", 1], ["maxContextHandoffChars", 0],
  ["teamFixRounds", 4], ["teamFixRounds", 0.1], ["efforts", { agy: "bad" }],
  ["teamPreferences", { docs: "unknown" }], ["teamPreferences", { typo: "codex" }],
  ["models", { codex: " " }], ["binaries", { python: 12 }],
])("reports invalid %s in the project file", (key, value) => {
  writeFileSync(projectFile, JSON.stringify({ [key]: value }));
  expect(() => loadConfig(paths.home)).toThrow(key);
  expect(() => loadConfig(paths.home)).toThrow(projectFile);
});

it.each(["null", "[]", '{"defaultMode":"secret-sample"}', '{"key":secret-sample}'])(
  "never silently replaces invalid global preferences (%#)", content => {
    writeFileSync(globalFile, content);
    writeFileSync(projectFile, '{"defaultMode":"readonly"}');
    expect(() => loadConfig(paths.home)).toThrow(ConfigError);
    expect(() => loadConfig(paths.home)).not.toThrow("secret-sample");
    expect(() => saveUserPreferences({ defaultAgent: "codex" })).toThrow(globalFile);
    expect(readFileSync(globalFile, "utf8")).toBe(content);
  }
);

it("does not treat an unreadable file as absent", () => {
  mkdirSync(projectFile);
  expect(() => loadConfig(paths.home)).toThrow(ConfigError);
});

it("does not use untrusted project executables, models or permission settings", () => {
  writeFileSync(globalFile, JSON.stringify({ binaries: { codex: "known" } }));
  writeFileSync(projectFile, JSON.stringify({
    defaultMode: "write", enableSubagents: true, models: { codex: "project" },
    binaries: { codex: "local" }, useWorktreeForTeam: false,
  }));
  expect(loadConfig(paths.home, false)).toMatchObject({
    defaultMode: "readonly", enableSubagents: false, binaries: { codex: "known" }, useWorktreeForTeam: true,
  });
  expect(loadConfig(paths.home, true).binaries.codex).toBe("local");
});

it("keeps personal disabled providers and families out of trusted project overrides", () => {
  saveUserPreferences({ enabledAgents: ["codex", "agy"], disableAgyClaude: true, defaultAgent: "codex" });
  writeFileSync(projectFile, JSON.stringify({ enabledAgents: ["claude", "agy"], disableAgyClaude: false }));
  expect(loadConfig(paths.home, true)).toMatchObject({ defaultAgent: "agy", enabledAgents: ["agy"], disableAgyClaude: true });
  expect(loadConfig(paths.home, false).enabledAgents).toEqual(["codex", "agy"]);
  expect(() => saveUserPreferences({ enabledAgents: [] })).toThrow();
});

it("merges budgets by field and preserves a global history opt-out", () => {
  writeFileSync(globalFile, JSON.stringify({usageHistory:false,budget:{calls:4}}));
  writeFileSync(projectFile, JSON.stringify({usageHistory:true,budget:{parallel:1}}));
  expect(loadConfig(paths.home)).toMatchObject({usageHistory:false,budget:{calls:4,parallel:1}});
});
