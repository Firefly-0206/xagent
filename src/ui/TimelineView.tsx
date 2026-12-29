import { terminalText } from "../terminal-text.js";
import React, { useEffect, useState } from "react";
import { Box, Static, Text, useStdout } from "ink";
import { formatUsage } from "../providers/usage.js";
import {
  AGENT_META,
  type AgentId,
  type AgentLiveStatus,
  type TimelineItem,
} from "../types.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface TimelineViewProps {
  items: TimelineItem[];
  liveStatuses: Record<AgentId, AgentLiveStatus>;
}

export const TimelineView: React.FC<TimelineViewProps> = ({
  items,
  liveStatuses,
}) => {
  const { stdout } = useStdout();
  const previewWidth = Math.max(8, Math.floor(((stdout.columns || 80) - 12) / 2));
  const [frameIdx, setFrameIdx] = useState(0);
  const activeAgents = (["claude", "codex", "agy"] as AgentId[]).filter((id) => {
    const st = liveStatuses[id]?.state;
    return st === "thinking" || st === "streaming" || st === "tool";
  });

  useEffect(() => {
    if (activeAgents.length === 0) return;
    const timer = setInterval(() => {
      setFrameIdx((prev) => (prev + 1) % SPINNER_FRAMES.length);
    }, 150);
    return () => clearInterval(timer);
  }, [activeAgents.length]);

  return (
    <Box flexDirection="column">
      <Static items={items}>
        {(item) => <CompletedTimelineItem key={item.id} item={item} />}
      </Static>

      {activeAgents.length > 0 && (
        <Box
          flexDirection="column"
          borderStyle="single"
          borderColor="cyan"
          paddingX={1}
          marginY={1}
        >
          <Text bold color="cyan">
            {SPINNER_FRAMES[frameIdx]} 正在运行官方 Agent 进程 (按 Esc 可随时中止)
          </Text>
          {activeAgents.map((id) => {
            const st = liveStatuses[id];
            const meta = AGENT_META[id];
            const elapsedSec = st.startedAt
              ? ((Date.now() - st.startedAt) / 1000).toFixed(1)
              : "0.0";
            const preview = terminalText(st.previewText || "")
              .trim()
              .split(/\r?\n/)
              .slice(-2)
              .map(line => Array.from(line.replace(/\t/g, " ")).slice(-previewWidth).join(""))
              .join("\n");

            return (
              <Box key={id} flexDirection="column" marginTop={1}>
                <Box>
                  <Text bold color={meta.badgeColor}>
                    [{meta.name}]
                  </Text>
                  <Text dimColor> ({elapsedSec}s) · </Text>
                  <Text color="yellow">
                    {st.state === "thinking"
                      ? "思考推理中..."
                      : st.state === "tool"
                      ? `调用工具: ${terminalText(st.detail || "")}`
                      : "流式生成回复中..."}
                  </Text>
                </Box>
                {st.state === "tool" && st.toolResult && (
                  <Box marginLeft={2}>
                    <Text color={st.toolResult.isError ? "red" : "green"}>
                      {st.toolResult.isError ? "✗ " : "✓ "}
                    </Text>
                    <Text color={st.toolResult.isError ? "red" : undefined} dimColor={!st.toolResult.isError}>
                      {terminalText(st.toolResult.summary)}
                    </Text>
                  </Box>
                )}
                {preview.length > 0 && (
                  <Box marginLeft={2}>
                    <Text dimColor wrap="truncate-end">{preview}</Text>
                  </Box>
                )}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
};

const CompletedTimelineItem: React.FC<{ item: TimelineItem }> = ({ item }) => {
  if (item.role === "user") {
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Box>
          <Text bold color="white" backgroundColor="blue">
            {" YOU "}
          </Text>
          <Text bold> {terminalText(item.content)}</Text>
        </Box>
      </Box>
    );
  }

  if (item.role === "system") {
    return (
      <Box flexDirection="column" marginBottom={1} paddingLeft={1}>
        <Text color={item.isError ? "red" : "cyan"}>
          {item.isError ? "✖ " : "◆ "}
          {item.workflowTag ? `[${terminalText(item.workflowTag)}] ` : ""}
          {terminalText(item.content)}
        </Text>
      </Box>
    );
  }

  const meta = item.agent ? AGENT_META[item.agent] : undefined;
  const durationLabel =
    item.durationMs !== undefined
      ? `${(item.durationMs / 1000).toFixed(1)}s`
      : undefined;

  return (
    <Box
      flexDirection="column"
      marginBottom={1}
      paddingLeft={1}
      borderStyle="single"
      borderLeft={true}
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={item.isError ? "red" : meta?.badgeColor ?? "gray"}
    >
      <Box>
        <Text bold color={item.isError ? "red" : meta?.badgeColor ?? "white"}>
          ● {meta?.name ?? "Agent"}
        </Text>
        {item.modelUsed ? (
          <Text color="cyan"> ({terminalText(item.modelUsed)})</Text>
        ) : null}
        {item.workflowTag ? (
          <Text dimColor> [{terminalText(item.workflowTag)}]</Text>
        ) : null}
        {durationLabel ? <Text dimColor> · {durationLabel}</Text> : null}
        {item.usage ? <Text dimColor> · {formatUsage(item.usage)}</Text> : null}
        {item.toolCalls && item.toolCalls.length > 0 ? (
          <Text dimColor> · {item.toolCalls.length} 次工具调用</Text>
        ) : null}
        {item.toolCalls && item.toolCalls.some((tc) => tc.isError) ? (
          <Text color="red"> · {item.toolCalls.filter((tc) => tc.isError).length} 次失败</Text>
        ) : null}
      </Box>

      {item.toolCalls && item.toolCalls.length > 0 && (
        <Box flexDirection="column" marginLeft={2} marginTop={0}>
          {item.toolCalls.slice(-5).map((tc, i) =>
            tc.isError ? (
              <Text key={i} color="red">
                ↳ ✗ {terminalText(tc.toolName)}
                {tc.summary ? `: ${terminalText(tc.summary)}` : ""}
              </Text>
            ) : (
              <Text key={i} dimColor>
                ↳ 🛠 {terminalText(tc.toolName)}
                {tc.summary ? `: ${terminalText(tc.summary)}` : ""}
              </Text>
            )
          )}
        </Box>
      )}

      <Box marginTop={0} marginLeft={1}>
        <Text color={item.isError ? "red" : undefined}>
          {terminalText(item.content).trim() || "（无文本输出）"}
        </Text>
      </Box>
    </Box>
  );
};
