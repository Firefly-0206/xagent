import React from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { Box, render } from "ink";
import { expect, it } from "vitest";
import { observeTeamTurn, type TeamEvent } from "../src/orchestrator/team-events.js";
import { TeamPanel } from "../src/ui/TeamPanel.js";
import { clock, completed, initialProgress, teamSummary, updateProgress } from "../src/ui/team-progress.js";

const usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: 10 };
function fixture() {
  let p = initialProgress(0);
  const emit = (event: TeamEvent, now = 0) => { p = updateProgress(p, event, now); };
  emit({ type: "start", id: "123456789abc", isolated: true, resumed: true, round: 0 });
  emit({ type: "usage", usage });
  emit({ type: "plan", tasks: [
    { id: "a", title: "登录界面", assignee: "codex" },
    { id: "b", title: "接口测试与回归检查功能", assignee: "codex" },
  ] });
  emit({ type: "step", id: "a", agent: "codex", state: "开发" }, 1000);
  emit({ type: "step", id: "b", agent: "codex", state: "开发" }, 2000);
  emit({ type: "activity", id: "b", label: "Edit" });
  emit({ type: "usage", id: "a", usage });
  emit({ type: "step", id: "a", agent: "codex", state: "完成" }, 6000);
  return { emit, current: () => p };
}

it("tracks parallel jobs by subtask, accumulating retries and repairs without double counting", () => {
  const { current, emit } = fixture();
  expect(current().rows[1].activity).toBe("Edit");
  expect(current().rows[0].elapsed).toBe(5000);
  expect(completed(current())).toBe(1);
  emit({ type: "step", id: "b", agent: "codex", state: "失败" }, 8000);
  emit({ type: "step", id: "b", agent: "agy", state: "开发" }, 9000);
  emit({ type: "usage", id: "b" });
  emit({ type: "step", id: "b", agent: "agy", state: "完成" }, 14000);
  emit({ type: "phase", phase: "修复", round: 1 });
  emit({ type: "step", id: "a", agent: "codex", state: "修复" }, 20000);
  emit({ type: "usage", id: "a", usage });
  emit({ type: "step", id: "a", agent: "codex", state: "完成" }, 23000);
  expect(current().rows[0].elapsed).toBe(8000);
  expect(current().rows[1].elapsed).toBe(11000);
  expect(completed(current())).toBe(2);
  const summary = teamSummary(current(), "已完成", 23000);
  expect(summary).toContain("360 tokens（仅已上报）");
  expect(summary).toContain("codex → agy");
  expect(summary).toContain("240 tokens");
  expect(clock(3661000)).toBe("01:01:01");
});

it("does not show raw reasoning, answers or tool payloads in the panel", async () => {
  const events: TeamEvent[] = [];
  await observeTeamTurn(e => events.push(e), { cwd: ".", mode: "write", prompt: "test" }, async opts => {
    for (let i = 0; i < 3; i++) opts.onEvent?.({ type: "thinking", agent: "agy", text: "private" });
    opts.onEvent?.({ type: "tool_call", agent: "agy", toolName: "Edit", summary: "private" });
    opts.onEvent?.({ type: "text", agent: "agy", text: "private" });
    return { agent: "agy", ok: true, text: "private", thinking: "", durationMs: 1, toolCalls: [], usage };
  }, "b");
  expect(events.map(e => e.type)).toEqual(["activity", "activity", "activity", "usage"]);
  expect(JSON.stringify(events)).not.toContain("private");
});

it.each([41, 65, 96])("renders a readable live panel at %i columns", width => {
  const stdout = Object.assign(new PassThrough(), { columns: width });
  let frame = "";
  stdout.on("data", data => {
    if (data.toString().includes("TEAM")) frame = stripVTControlCharacters(data.toString());
  });
  const p = fixture().current();
  p.started = Date.now();
  p.rows[1].since = p.started;
  const app = render(<Box flexDirection="column" paddingX={1}><TeamPanel progress={p} stopping={false} /></Box>,
    { stdout: stdout as unknown as NodeJS.WriteStream, debug: true, patchConsole: false });
  try {
    expect(frame).toContain("登录界面");
    expect(frame).toContain("接口测试");
    expect(frame).toContain("1/2");
    expect(frame).toContain("240 tokens");
    if (width >= 78) expect(frame).toContain("开发 · Edit");
    expect(frame).toContain("Esc 暂停");
  } finally {
    app.unmount();
    app.cleanup();
  }
});
