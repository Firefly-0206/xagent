import { terminalText } from "../terminal-text.js";
import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import { AGENT_META } from "../types.js";
import { clock, completed, tokens, type TeamProgress } from "./team-progress.js";

const badge = {
  阻塞: ["!", "red"], 等待: ["○", "gray"], 开发: ["●", "cyan"], 修复: ["●", "yellow"],
  完成: ["✓", "green"], 复用: ["↻", "green"], 失败: ["×", "red"], 中断: ["Ⅱ", "yellow"],
};
const statusColor = (value: string) => value.endsWith("通过") ? "green"
  : value === "失败" || value === "无有效结论" ? "red"
  : value === "等待" || value === "跳过" ? "gray" : "yellow";

export function TeamPanel({ progress: p, stopping }: { progress: TeamProgress; stopping: boolean }) {
  const { stdout } = useStdout();
  const [now, setNow] = useState(Date.now);
  const [columns, setColumns] = useState(stdout.columns || 80);
  useEffect(() => {
    const resize = () => setColumns(stdout.columns || 80);
    const timer = setInterval(() => setNow(Date.now()), 500);
    stdout.on("resize", resize);
    return () => {
      clearInterval(timer);
      stdout.off("resize", resize);
    };
  }, [stdout]);
  const wide = columns >= 78;
  const narrow = columns < 54;
  const done = completed(p);
  const count = p.rows.length;
  const slots = wide ? 16 : 8;
  const filled = count ? Math.floor(slots * done / count) : 0;
  const phase = stopping ? "正在停止，保存进度" : p.phase === "验收" && p.round ? "复验" : p.phase;
  return (
    <Box width={Math.max(1, columns - 2)} flexDirection="column" borderStyle="round" borderColor={stopping ? "yellow" : "cyan"} paddingX={narrow ? 0 : 1}>
      <Box justifyContent="space-between">
        <Text bold color="cyan" wrap="truncate-end">TEAM{!narrow && `  ${p.id}${p.resumed ? " · 续跑" : ""}`}</Text>
        <Text wrap="truncate-end">
          <Text bold>{clock(now - p.started)}</Text>  ·  {tokens(p.usage)} tokens{p.missing ? "*" : ""}
        </Text>
      </Box>
      <Text wrap="truncate-end">
        <Text color={stopping ? "yellow" : "cyan"} bold>{phase}</Text>
        {!stopping && p.round > 0 && `  第 ${p.round} 轮`}
        {!stopping && p.agent && <Text color={AGENT_META[p.agent].badgeColor}>  {p.agent}</Text>}
        {!stopping && p.activity && <Text dimColor> · {p.activity}</Text>}
        {!stopping && count > 0 && <>
          {"  "}<Text color="green">{"━".repeat(filled)}</Text><Text color="gray">{"─".repeat(slots - filled)}</Text>
          {`  ${done}/${count}`}{!narrow && " 子任务"}{count > 0 && !narrow && " " + Math.floor(done * 100 / count) + "%"}{p.overlaps ? " ⚠" + p.overlaps : ""}
        </>}
      </Text>
      {count > 0 && <Box flexDirection="column" marginY={1}>
        {p.rows.map(row => {
          const [symbol, color] = badge[row.state];
          const duration = row.elapsed + (row.since === undefined ? 0 : Math.max(0, now - row.since));
          return (
            <Box key={row.id}>
              <Box width={9} flexShrink={0}>
                <Text color={color}>{symbol} </Text>
                <Text color={AGENT_META[row.agent].badgeColor} bold>{row.agent}</Text>
              </Box>
              <Box flexGrow={1} flexBasis={0} marginRight={1}>
                <Text wrap="truncate-end">{terminalText((row.dependsOn?.length ? row.id + " ← " + row.dependsOn.join(",") + " " : p.rows.some(r => r.dependsOn?.length) ? row.id + " " : "") + (row.title || row.id))}</Text>
              </Box>
              <Box width={wide ? 22 : 6} flexShrink={0}>
                <Text wrap="truncate-end" color={color}>{row.state}{wide && row.activity ? " · " + terminalText(row.activity) : ""}</Text>
              </Box>
              {!narrow && <Box width={9} flexShrink={0} justifyContent="flex-end">
                <Text dimColor>{row.state === "等待" || (!duration && row.state === "复用") ? "—" : clock(duration)}</Text>
              </Box>}
              {wide && <Box width={13} flexShrink={0} justifyContent="flex-end">
                <Text dimColor>{row.usage ? tokens(row.usage) + " tok" : "—"}</Text>
              </Box>}
            </Box>
          );
        })}
      </Box>}
      <Text wrap="truncate-end">
        集成 <Text color={statusColor(p.integration)}>{p.integration}</Text>
        {"   "}验收 <Text color={statusColor(p.review)}>{p.review}</Text>
        {wide && <Text dimColor>   ·   {p.isolated ? "Git Worktree" : "当前工作区"}</Text>}
      </Text>
      <Text dimColor wrap="truncate-end">{stopping ? "请等待任务收尾" : "Esc 暂停"}{p.missing ? "   * 仅统计已上报用量" : ""}</Text>
    </Box>
  );
}
