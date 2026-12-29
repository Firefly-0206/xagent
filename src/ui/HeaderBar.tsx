import React from "react";
import { Box, Text, useStdout } from "ink";
import { formatModelBadge } from "../models.js";
import {
  AGENT_META,
  type AgentId,
  type EffortLevel,
  type PermissionMode,
  type ProviderHealth,
} from "../types.js";

export interface HeaderBarProps {
  cwd: string;
  gitBranch?: string;
  leadAgent: AgentId;
  mode: PermissionMode;
  useWorktree: boolean;
  enableSubagents: boolean;
  enabled?: AgentId[];
  paused?: Partial<Record<AgentId, string>>;
  health?: Record<AgentId, ProviderHealth>;
  models: Record<AgentId, string | undefined>;
  efforts: Record<AgentId, EffortLevel | undefined>;
}

export const HeaderBar: React.FC<HeaderBarProps> = ({
  cwd,
  gitBranch,
  leadAgent,
  mode,
  useWorktree,
  enableSubagents,
  health,
  enabled,
  paused,
  models,
  efforts,
}) => {
  const { stdout } = useStdout();
  if (stdout.columns && stdout.columns < 76) {
    return <Text wrap="truncate-end">XAgent · {mode.toUpperCase()} · {leadAgent} · {gitBranch ?? cwd}</Text>;
  }
  const leadMeta = AGENT_META[leadAgent];
  const leadModelBadge = formatModelBadge(leadAgent, models[leadAgent], efforts[leadAgent]);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
      marginBottom={1}
    >
      <Box justifyContent="space-between" flexWrap="wrap">
        <Box>
          <Text bold color="cyan">
            ✦ XAgent CLI
          </Text>
          <Text dimColor> · 已启用 {enabled?.length ?? 3} 位助手</Text>
        </Box>
        <Box>
          {(enabled ?? ["claude", "codex", "agy"] as AgentId[]).map((id, idx) => {
            const h = health?.[id];
            const ok = h?.available && !paused?.[id];
            const modBadge = formatModelBadge(id, models[id], efforts[id]);
            return (
              <Box key={id} marginLeft={idx === 0 ? 0 : 2}>
                <Text color={ok ? "green" : "gray"}>{ok ? "●" : "○"} </Text>
                <Text bold={id === leadAgent} color={ok ? "white" : "gray"}>
                  {AGENT_META[id].name}
                </Text>
                <Text dimColor> [{paused?.[id] ?? modBadge}]</Text>
              </Box>
            );
          })}
        </Box>
      </Box>

      <Box justifyContent="space-between" flexWrap="wrap" marginTop={0}>
        <Box>
          <Text dimColor>目录: </Text>
          <Text>{cwd}</Text>
          {gitBranch ? (
            <Text color="magenta"> ({gitBranch})</Text>
          ) : null}
        </Box>

        <Box>
          <Text dimColor>主控: </Text>
          <Text bold color={leadMeta.badgeColor}>
            {leadMeta.name} ({leadModelBadge})
          </Text>
          <Text dimColor> │ 权限: </Text>
          <Text bold color={mode === "write" ? "green" : "yellow"}>
            {mode === "write" ? "WRITE (读写执行)" : "READONLY (只读规划)"}
          </Text>
          <Text dimColor> │ 子代理MCP: </Text>
          <Text bold color={enableSubagents ? "green" : "gray"}>
            {enableSubagents ? "ON" : "OFF"}
          </Text>
          <Text dimColor> │ Worktree: </Text>
          <Text color={useWorktree ? "cyan" : "gray"}>
            {useWorktree ? "ON" : "OFF"}
          </Text>
        </Box>
      </Box>
    </Box>
  );
};
