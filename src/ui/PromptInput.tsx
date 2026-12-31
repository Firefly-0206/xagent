import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput, useStdin } from "ink";
import { matchSuggestions } from "../commands.js";
import { AGENT_META, type AgentId, type PermissionMode } from "../types.js";

export interface PromptInputProps {
  leadAgent: AgentId;
  enabled?: AgentId[];
  mode: PermissionMode;
  isBusy: boolean;
  teamActive?: boolean;
  hidden?: boolean;
  seed?: { text: string };
  onSubmit: (value: string) => void;
  onToggleMode: () => void;
  onCancelBusy: () => void;
  onExit: () => void;
}

export const PromptInput: React.FC<PromptInputProps> = ({
  leadAgent,
  enabled,
  mode,
  isBusy,
  teamActive,
  hidden, seed,
  onSubmit,
  onToggleMode,
  onCancelBusy,
  onExit,
}) => {
  const [chars, setChars] = useState<string[]>([]);
  const [cursor, setCursor] = useState(0);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);

  useEffect(() => {
    if (!seed) return;
    setChars([...seed.text]);
    setCursor([...seed.text].length);
    setHistoryIdx(-1);
  }, [seed]);

  const rawKey = useRef("");
  const paste = useRef("");
  const draft = useRef({ chars: [] as string[], cursor: 0 });
  const { stdin } = useStdin();
  // Ink 5 removes Home and End sequences before passing keys to useInput.
  useEffect(() => {
    if (hidden || isBusy || teamActive) return;
    const move = (chunk: Buffer | string) => {
      const raw = chunk.toString();
      rawKey.current = raw;
      if (/^\x1b(?:\[H|OH|\[[17]~)$/.test(raw)) setCursor(0);
      if (/^\x1b(?:\[F|OF|\[[48]~)$/.test(raw)) setCursor(chars.length);
    };
    stdin.on("data", move);
    return () => { stdin.off("data", move); };
  }, [stdin, hidden, isBusy, teamActive, chars.length]);

  const value = chars.join("");
  const suggestions = !isBusy ? matchSuggestions(value, enabled) : [];

  useInput((input, key) => {
    // Ink strips the leading escape from bracketed paste. Keep the raw payload,
    // including newlines, as editable text until an explicit Enter.
    const raw = rawKey.current;
    const startPaste="\x1b[200~", endPaste="\x1b[201~";
    const partial=(s:string)=>[2,3,4,5].some(n=>s.endsWith(startPaste.slice(0,n)));
    if (!isBusy && !teamActive && (paste.current || raw.includes(startPaste) || partial(raw))) {
      let rest=paste.current+raw;
      paste.current="";
      let text="";
      for (;;) {
        const begin=rest.indexOf(startPaste);
        if (begin<0) {
          if (partial(rest)) {
            const split=rest.lastIndexOf("\x1b");
            paste.current=rest.slice(split);
            rest=rest.slice(0,split);
          }
          text+=rest;
          break;
        }
        text+=rest.slice(0,begin);
        const end=rest.indexOf(endPaste,begin+startPaste.length);
        if (end<0) { paste.current=rest.slice(begin); break; }
        text+=rest.slice(begin+startPaste.length,end);
        rest=rest.slice(end+endPaste.length);
      }
      const incoming=Array.from(text.replace(/\r\n?/g,"\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g,""));
      if (incoming.length) {
        setChars([...chars.slice(0,cursor),...incoming,...chars.slice(cursor)]);
        setCursor(cursor+incoming.length);
      }
      return;
    }
    if (!isBusy && !teamActive && /^[\x08\x7f]{2,}$/.test(raw)) {
      const start = Math.max(0,cursor-raw.length);
      setChars([...chars.slice(0,start), ...chars.slice(cursor)]);
      setCursor(start);
      return;
    }
    if (!isBusy && !teamActive && /^(?:\x1b\[[CD]){2,}$/.test(raw)) {
      let position = cursor;
      for (let i=2;i<raw.length;i+=3) position = Math.max(0,Math.min(chars.length,position + (raw[i] === "C" ? 1 : -1)));
      setCursor(position);
      return;
    }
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
      } else if (chars.length > 0 || historyIdx !== -1) {
        setHistoryIdx(-1);
        setChars([]);
        setCursor(0);
      }
      return;
    }

    if (teamActive || isBusy) return;
    if (key.tab && key.shift) {
      onToggleMode();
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

    // A single trailing CR may arrive in the same read as typed characters.
    // Embedded newlines and CRLF belong to a multiline paste.
    const combined = /^[^\r\n]+\r$/.test(input);
    if (key.return || combined) {
      const trimmed = combined
        ? [...chars.slice(0, cursor), input.slice(0, -1), ...chars.slice(cursor)].join("").trim()
        : value.trim();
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
      if (historyIdx === -1) draft.current = { chars, cursor };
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
        setChars(draft.current.chars);
        setCursor(draft.current.cursor);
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

    if (key.ctrl) {
      if (input === "a") setCursor(0);
      if (input === "e") setCursor(chars.length);
      if (input === "u" || input === "w") {
        let start = cursor;
        if (input === "u") start = 0;
        else {
          while (start && /\s/.test(chars[start - 1])) start--;
          while (start && !/\s/.test(chars[start - 1])) start--;
        }
        setChars([...chars.slice(0, start), ...chars.slice(cursor)]);
        setCursor(start);
      }
      return;
    }

    const backward = key.backspace || (key.delete && rawKey.current === "\x7f");
    if (key.delete && !backward) {
      setChars([...chars.slice(0, cursor), ...chars.slice(cursor + 1)]);
      return;
    }

    if (backward) {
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
      const clean = input.replace(/\r\n?/g, "\n");
      const incoming = Array.from(clean);
      setChars((prev) => [
        ...prev.slice(0, cursor),
        ...incoming,
        ...prev.slice(cursor),
      ]);
      setCursor((c) => c + incoming.length);
    }
  }, { isActive: !hidden });

  if (teamActive || hidden) return null;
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
              输入指令，或使用 @助手名 / @all / /team / /review / /help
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
          Shift+Tab 切换读写/只读 · /agents 管理助手 · /council 会诊 · /team 协作流水线
        </Text>
        <Text dimColor>Ctrl+C 退出</Text>
      </Box>
    </Box>
  );
};
