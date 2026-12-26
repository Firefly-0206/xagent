import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, expect, it, vi } from "vitest";
import { registerMcpInAntigravityGlobalConfig } from "../src/mcp/subagent-config.js";

const home = mkdtempSync(join(tmpdir(), "xa-mcp-"));
const dir = join(home, ".gemini", "config");
mkdirSync(dir, { recursive: true });
const path = join(dir, "mcp_config.json");
vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => home }));
vi.mock("../src/config.js", () => ({ resolveAgyBinary: () => undefined }));
afterAll(() => rmSync(home, { recursive: true, force: true }));

it.each(["[]", "null", '{"mcpServers":[]}', '{"mcpServers":null}', '{"mcpServers":"text"}'])(
  "rejects invalid MCP shape %s without a write", raw => {
    writeFileSync(path, raw);
    expect(registerMcpInAntigravityGlobalConfig(home).ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(raw);
  });

it("preserves unrelated MCP entries", () => {
  writeFileSync(path, '{"mcpServers":{"old":{"command":"keep"}}}');
  expect(registerMcpInAntigravityGlobalConfig(home).ok).toBe(true);
  const { mcpServers } = JSON.parse(readFileSync(path, "utf8"));
  expect(mcpServers.old.command).toBe("keep");
  expect(mcpServers.xagent_subagents.command).toBe(process.execPath);
});
