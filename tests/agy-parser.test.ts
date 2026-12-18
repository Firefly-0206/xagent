import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createAgyCliParserState, parseAgyJsonLine } from "../src/providers/antigravity.js";
import type { StreamEvent } from "../src/types.js";

// Real `agy -p --output-format stream-json` output (agy 1.5.27), local paths anonymised.
function replay(fixture: string) {
  const lines = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim());
  const state = createAgyCliParserState();
  const events: StreamEvent[] = [];
  for (const line of lines) parseAgyJsonLine(line, state, (e) => events.push(e));
  return { state, events };
}

describe("agy 1.5.x stream-json tool steps (real output)", () => {
  it("records each tool once despite ACTIVE + DONE updates, with readable summaries", () => {
    const { state, events } = replay("agy-write-tools.jsonl");

    expect(state.toolCalls).toEqual([
      { toolName: "write_file", summary: "C:\\work\\agyB\\hello.txt" },
      { toolName: "run_command", summary: "git status --short" },
    ]);
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(2);
    expect(events.filter((e) => e.type === "tool_result")).toEqual([
      { type: "tool_result", agent: "agy", toolName: "write_file", summary: "完成" },
      {
        type: "tool_result",
        agent: "agy",
        toolName: "run_command",
        summary: "Command exited with code 0.",
      },
    ]);

    expect(state.errorMessage).toBeUndefined();
    expect(state.conversationId).toBe("5d187bff-a1e8-4331-8bfb-e39218f3a382");
    expect(state.fullText).toContain("?? hello.txt");
  });

  it("marks failed tool steps and still surfaces denied actions", () => {
    const { state, events } = replay("agy-plan-denied.jsonl");

    expect(state.toolCalls[0].toolName).toBe("run_command");
    expect(state.toolCalls[0].summary).toMatch(
      /^Get-ChildItem -Force → 失败: permission check failed/
    );
    expect(state.toolCalls[0].isError).toBe(true);
    expect(
      events.some(
        (e) => e.type === "tool_result" && e.isError === true && e.toolName === "run_command"
      )
    ).toBe(true);
    // From the final result's denied_actions.
    expect(state.toolCalls).toContainEqual({
      toolName: "permission_denied",
      summary: "已被权限拦截: Bash",
      isError: true,
    });
    // conversation_id is captured from step updates even before the result arrives.
    expect(state.conversationId).toBe("261d50e3-f110-4ffa-9ebc-dab807fdfb03");
    expect(state.fullText).toContain("inspect the workspace");
  });

  it("records a tool step that only ever reports DONE", () => {
    const state = createAgyCliParserState();
    parseAgyJsonLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 7,
          state: "DONE",
          step_type: "tool",
          tool_name: "view_file",
          tool_info: { name: "view_file", parameters: { AbsolutePath: "C:\\work\\a.ts" } },
        },
      }),
      state
    );
    expect(state.toolCalls).toEqual([{ toolName: "view_file", summary: "C:\\work\\a.ts" }]);
  });
});
