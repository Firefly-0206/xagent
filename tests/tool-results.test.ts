import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createClaudeParserState, parseClaudeJsonLine } from "../src/providers/claude.js";
import {
  createCodexParserState,
  parseCodexJsonLine,
  unwrapCodexShellCommand,
} from "../src/providers/codex.js";
import type { StreamEvent } from "../src/types.js";

function fixtureLines(name: string): string[] {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim());
}

const results = (events: StreamEvent[]) =>
  events.filter((e): e is Extract<StreamEvent, { type: "tool_result" }> => e.type === "tool_result");

// Both fixtures: real output (Claude Code 2.1.334 / codex-cli 0.173.0) for one succeeding
// and one failing git command; local paths anonymised.
describe("Claude tool_result events (real stream-json)", () => {
  it("pairs results with their tool_use by id and flags errors", () => {
    const state = createClaudeParserState();
    const events: StreamEvent[] = [];
    for (const line of fixtureLines("claude-tool-results.jsonl")) {
      parseClaudeJsonLine(line, state, (e) => events.push(e));
    }

    const res = results(events);
    expect(res).toHaveLength(3);
    expect(res[0]).toMatchObject({ toolName: "PowerShell", isError: false, summary: "?? a.txt" });
    expect(res[1]).toMatchObject({ toolName: "PowerShell", isError: true });
    expect(res[1].summary).toContain("requires approval");

    expect(state.toolCalls.map((c) => c.isError === true)).toEqual([false, true, true]);
    expect(state.toolCalls[0].summary).toBe("git status --short");
    expect(state.toolCalls[1].summary).toMatch(/^git definitely-not-a-command → 失败: /);
  });
});

describe("Codex tool_result events (real --json)", () => {
  it("reports exit codes and shows the bare command instead of the powershell wrapper", () => {
    const state = createCodexParserState();
    const events: StreamEvent[] = [];
    for (const line of fixtureLines("codex-tool-results.jsonl")) {
      parseCodexJsonLine(line, state, (e) => events.push(e));
    }

    expect(state.toolCalls).toHaveLength(2);
    expect(state.toolCalls[0]).toEqual({ toolName: "shell", summary: "git status --short" });
    expect(state.toolCalls[1].isError).toBe(true);
    expect(state.toolCalls[1].summary).toMatch(
      /^git definitely-not-a-command → 失败: 退出码 1, git: 'definitely-not-a-command' is not a git command/
    );

    const res = results(events);
    expect(res.map((r) => r.isError)).toEqual([false, true]);
    expect(res[0].summary).toBe("?? a.txt");
  });

  it("unwraps shell wrappers but leaves plain commands alone", () => {
    expect(
      unwrapCodexShellCommand(
        `"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'git log -1'`
      )
    ).toBe("git log -1");
    expect(unwrapCodexShellCommand(`/bin/bash -c 'echo ''hi'''`)).toBe("echo 'hi'");
    expect(unwrapCodexShellCommand("git status")).toBe("git status");
  });
});
