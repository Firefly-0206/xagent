import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { AGENTS } from "../agents.js";
import { AGENT_META, type AgentId } from "../types.js";

export function AgentPicker({ enabled, lead, report, onSave, onClose }: {
  enabled: AgentId[]; lead: AgentId; report: string;
  onSave: (ids: AgentId[]) => void; onClose: () => void;
}) {
  const [ids, set] = useState(enabled);
  const [cursor, move] = useState(0);
  const active = ids.includes(lead) ? lead : ids[0];
  useInput((input, key) => {
    if (key.escape || key.ctrl && input === "c") return onClose();
    if (key.upArrow || key.downArrow) move((cursor + (key.upArrow ? -1 : 1) + AGENTS.length) % AGENTS.length);
    if (input === " ") {
      const id = AGENTS[cursor];
      set(ids.includes(id) ? ids.filter(a => a !== id) : [...ids, id]);
    }
    if (key.return && ids.length) onSave(ids);
  });
  return <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
    <Text bold color="cyan">助手管理   {ids.length}/{AGENTS.length}   ·   全局偏好</Text>
    {AGENTS.map((id, i) => <Text key={id} color={cursor === i ? "cyan" : ids.includes(id) ? "white" : "gray"}>
      {cursor === i ? "❯ " : "  "}{ids.includes(id) ? "● " : "○ "}{AGENT_META[id].name}
      {id === active ? "  主控" : ""}{ids.includes(id) ? "  " + (enabled.includes(id) ? report.split("\n")[i].split(" · ").slice(1).join(" · ") : "待启用") : "  已禁用"}
    </Text>)}
    {!ids.length && <Text color="yellow">至少保留一位助手</Text>}
    <Text dimColor>↑↓ 移动 · 空格切换 · Enter 保存 · Esc 取消</Text>
  </Box>;
}
