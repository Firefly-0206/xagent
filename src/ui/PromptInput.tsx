import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { matchSuggestions } from "../commands.js";
import { AGENT_META, type AgentId, type PermissionMode } from "../types.js";

export interface PromptInputProps {
  leadAgent: AgentId;
  mode: PermissionMode;
  isBusy: boolean;
  teamActive?: boolean;
  onSubmit: (value: string) => void;
  onToggleMode: () => void;
  onCancelBusy: () => void;
  onExit: () => void;
}

export const PromptInput: React.FC<PromptInputProps> = ({
  leadAgent,
  mode,
  isBusy,
  teamActive,
  onSubmit,
  onToggleMode,
  onCancelBusy,
  onExit,
}) => {
  const [chars, setChars] = useState<string[]>([]);
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);

  const value = chars.join("");
  const suggestions = !isBusy ? matchSuggestions(value) : [];

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (isBusy) {
        onCancelBusy();
      } else {
        onExit();
      }
      return;
    }

    if (key.escape) {
      if (isBusy) {
        onCancelBusy();
      } else if (chars.length > 0) {
        setChars([]);
        setCursor(0);
      }
      return;
    }

    if (teamActive) return;
    if (key.tab && key.shift) {
      onToggleMode();
      return;
    }

    if (isBusy) {
      return;
    }

    if (key.tab) {
      if (suggestions.length > 0) {
        const firstToken = suggestions[0].label.split(" ")[0] + " ";
        const nextChars = Array.from(firstToken);
        setChars(nextChars);
        setCursor(nextChars.length);
      }
      return;
    }

    if (key.return) {
      const trimmed = value.trim();
      if (trimmed.length === 0) return;
      setHistory((prev) => [...prev.slice(-49), trimmed]);
      setHistoryIdx(-1);
      setChars([]);
      setCursor(0);
      onSubmit(trimmed);
      return;
    }

    if (key.upArrow) {
      if (history.length === 0) return;
      const nextIdx =
        historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(nextIdx);
      const histChars = Array.from(history[nextIdx]);
      setChars(histChars);
      setCursor(histChars.length);
      return;
    }

    if (key.downArrow) {
      if (historyIdx === -1) return;
      if (historyIdx >= history.length - 1) {
        setHistoryIdx(-1);
        setChars([]);
        setCursor(0);
      } else {
        const nextIdx = historyIdx + 1;
        setHistoryIdx(nextIdx);
        const histChars = Array.from(history[nextIdx]);
        setChars(histChars);
        setCursor(histChars.length);
      }
      return;
    }

    if (key.leftArrow) {
      setCursor((c) => Math.max(0, c - 1));
      return;
    }

    if (key.rightArrow) {
      setCursor((c) => Math.min(chars.length, c + 1));
      return;
    }

    if (key.backspace || key.delete) {
      if (cursor > 0) {
        setChars((prev) => [
          ...prev.slice(0, cursor - 1),
          ...prev.slice(cursor),
        ]);
        setCursor((c) => Math.max(0, c - 1));
      }
      return;
    }

    if (!key.ctrl && !key.meta && input.length > 0) {
      const clean = input.replace(/[\r\n]+/g, " ");
      const incoming = Array.from(clean);
      setChars((prev) => [
        ...prev.slice(0, cursor),
        ...incoming,
        ...prev.slice(cursor),
      ]);
      setCursor((c) => c + incoming.length);
    }
  });

  if (teamActive) return null;
  const beforeCursor = chars.slice(0, cursor).join("");
  const atCursor = chars[cursor] ?? " ";
  const afterCursor = chars.slice(cursor + 1).join("");
  const meta = AGENT_META[leadAgent];

  return (
    <Box flexDirection="column">
      <Box
        borderStyle="round"
        borderColor={isBusy ? "gray" : mode === "write" ? "green" : "yellow"}
        paddingX={1}
      >
        <Text bold color={meta.badgeColor}>
          [{meta.id}]
        </Text>
        <Text bold color={mode === "write" ? "green" : "yellow"}>
          {" "}
          ❯{" "}
        </Text>
        {isBusy ? (
          <Text dimColor>任务执行中... 按 Esc 中止当前运行</Text>
        ) : chars.length === 0 ? (
          <Box>
            <Text inverse> </Text>
            <Text dimColor>
              输入指令，或使用 @claude / @codex / @agy / @all / /team / /review / /help
            </Text>
          </Box>
        ) : (
          <Text>
            {beforeCursor}
            <Text inverse>{atCursor}</Text>
            {afterCursor}
          </Text>
        )}
      </Box>

      {suggestions.length > 0 && (
        <Box flexDirection="column" paddingX={2} marginTop={0}>
          {suggestions.slice(0, 6).map((s) => (
            <Box key={s.label}>
              <Text color="cyan" bold>
                {s.label.padEnd(26, " ")}
              </Text>
              <Text dimColor>{s.desc}</Text>
            </Box>
          ))}
          <Text dimColor>提示: 按 Tab 自动补全首项</Text>
        </Box>
      )}

      <Box justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          Shift+Tab 切换读写/只读 · @claude/@codex/@agy 点名 · /council 三方会诊 · /team 协作流水线
        </Text>
        <Text dimColor>Ctrl+C 退出</Text>
      </Box>
    </Box>
  );
};
