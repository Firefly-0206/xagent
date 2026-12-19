import { describe, expect, it } from "vitest";
import {
  buildAgyPermissionArgs,
  createAgyCliParserState,
  parseAgyJsonLine,
} from "../src/providers/antigravity.js";
import { buildClaudePermissionArgs } from "../src/providers/claude.js";
import type { StreamEvent } from "../src/types.js";

describe("agy permission flags", () => {
  it("never auto-approves in READONLY", () => {
    const ro = buildAgyPermissionArgs("readonly");
    expect(ro).toEqual(["--mode", "plan"]);
    expect(ro).not.toContain("--dangerously-skip-permissions");
  });

  it("requests sandboxed edits without bypassing additional approvals", () => {
    const rw = buildAgyPermissionArgs("write");
    expect(rw).toContain("accept-edits");
    expect(rw).toContain("--sandbox");
    expect(rw).not.toContain("--dangerously-skip-permissions");
  });

  it("surfaces denied_actions from a real agy 1.5.27 plan-mode result", () => {
    // Captured from `agy -p ... --mode plan --output-format stream-json` without auto-approval.
    const line = JSON.stringify({
      event: "result",
      result: {
        conversation_id: "261d50e3-f110-4ffa-9ebc-dab807fdfb03",
        status: "SUCCESS",
        response: "I'll first inspect the workspace directory.\n",
        num_turns: 1,
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
    });
    const state = createAgyCliParserState();
    const events: StreamEvent[] = [];
    parseAgyJsonLine(line, state, (e) => events.push(e));

    expect(state.errorMessage).toBeUndefined();
    expect(state.toolCalls).toEqual([
      { toolName: "permission_denied", summary: "已被权限拦截: Bash", isError: true },
    ]);
    expect(events.some((e) => e.type === "tool_result")).toBe(true);
    expect(state.fullText).toContain("inspect the workspace");
  });
});

describe("Claude permission flags", () => {
  it("allows the PowerShell tool in WRITE mode on Windows, where Claude runs commands through it", () => {
    const win = buildClaudePermissionArgs("write", false, "win32");
    expect(win).toEqual(["--allowedTools=Read,Edit,Write,Glob,Grep,Bash,PowerShell"]);
    expect(buildClaudePermissionArgs("write", false, "linux")).toEqual([
      "--allowedTools=Read,Edit,Write,Glob,Grep,Bash",
    ]);
  });

  it("keeps READONLY on plan mode with no shell tools, even with subagents mounted", () => {
    expect(buildClaudePermissionArgs("readonly", false, "win32")).toEqual([
      "--permission-mode",
      "plan",
    ]);
    const ro = buildClaudePermissionArgs("readonly", true, "win32");
    expect(ro.join(" ")).toContain("mcp__xagent_subagents__delegate_to_subagent");
    expect(ro.join(" ")).not.toMatch(/Bash|PowerShell|Edit|Write/);
  });
});
