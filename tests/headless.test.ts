import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHeadlessPrinter } from "../src/headless.js";
import { displayWidth, padDisplay } from "../src/ui/text-width.js";

let out = "";
beforeEach(() => {
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => {
    out += s;
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(console, "log").mockImplementation((s: string) => {
    out += `${s}\n`;
  });
});
afterEach(() => vi.restoreAllMocks());

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("headless printer", () => {
  it("ends a half-written line before a parallel agent's tool line", () => {
    const p = createHeadlessPrinter();
    p.onStreamEvent({ type: "text", agent: "codex", text: "我会先检查现有实现。" });
    p.onStreamEvent({ type: "tool_call", agent: "codex", toolName: "shell", summary: "git status" });
    const lines = plain(out).split("\n");
    expect(lines).toContain("我会先检查现有实现。");
    expect(lines.some((l) => l.startsWith("  ↳ 🛠 [Codex] shell"))).toBe(true);
  });

  it("prints one start line per agent until its result, and XAgent's own notes", () => {
    const p = createHeadlessPrinter();
    p.onStreamEvent({ type: "init", agent: "agy" });
    p.onStreamEvent({ type: "init", agent: "agy", sessionId: "c1" });
    p.onStreamEvent({ type: "thinking", agent: "agy", text: "\n[xagent] 本次改用 claude-sonnet-5-5。\n" });
    p.onStreamEvent({ type: "thinking", agent: "agy", text: "model's own reasoning" });
    p.onAgentResult({ agent: "agy", ok: true, text: "", thinking: "", toolCalls: [], durationMs: 1 });
    p.onStreamEvent({ type: "init", agent: "agy" });
    const text = plain(out);
    expect(text.match(/已启动/g)).toHaveLength(2);
    expect(text).toContain("  ↻ 本次改用 claude-sonnet-5-5。");
    expect(text).not.toContain("model's own reasoning");
  });

  it("prints results that were never streamed, with their usage", () => {
    const p = createHeadlessPrinter();
    p.onAgentResult(
      {
        agent: "codex",
        ok: true,
        text: "**[HIGH] a.js:1** — bug",
        thinking: "",
        toolCalls: [],
        durationMs: 2000,
        notStreamed: true,
        usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: 0 },
      },
      "review"
    );
    expect(plain(out)).toBe("\n● [review] Codex\n**[HIGH] a.js:1** — bug\n  ⓘ [Codex] 2.0s · 输入 1.0k · 输出 10\n");
  });
});

describe("terminal text width", () => {
  it("counts Chinese characters as two columns so labels line up", () => {
    expect(displayWidth("合计")).toBe(4);
    expect(displayWidth("Claude Code")).toBe(11);
    expect(displayWidth(padDisplay("合计", 12))).toBe(12);
    expect(padDisplay("Claude Code", 12)).toBe("Claude Code ");
  });
});

it("does not emit terminal control bytes from split model output, notes or tools", () => {
  const printer = createHeadlessPrinter();
  for (const text of ["中文\x1b", "]52;c;YQ==\x07", "\x9b2J\r", "\x1b]8;;https://example.org\x07link\x1b]8;;\x07"]) {
    printer.onStreamEvent({ type: "text", agent: "claude", text });
  }
  printer.onSystemNote("note\x1b[2J");
  printer.onStreamEvent({ type: "tool_call", agent: "claude", toolName: "tool\x1b", summary: "summary\x07" });
  expect(plain(out)).toContain("中文");
  expect(plain(out)).not.toMatch(/[\x07\x1b\x9b\r]/);
});

it("includes the reason for a failed nonstreamed review",()=>{
  const error=vi.spyOn(console,"error").mockImplementation(()=>{});
  createHeadlessPrinter().onAgentResult?.({agent:"codex",ok:false,text:"",thinking:"",durationMs:1,toolCalls:[],notStreamed:true,error:"审查结果不完整"},"review");
  expect(error).toHaveBeenCalledWith(expect.stringContaining("审查结果不完整"));
});
