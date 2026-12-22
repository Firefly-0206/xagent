import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { EFFORT_LEVELS, MODEL_CATALOG } from "../models.js";
import { AGENT_META, type AgentId, type EffortLevel } from "../types.js";

export interface ModelPickerProps {
  initialAgent: AgentId;
  currentModels: Record<AgentId, string | undefined>;
  currentEfforts: Record<AgentId, EffortLevel | undefined>;
  onApply: (params: {
    agent: AgentId;
    model: string | undefined;
    effort: EffortLevel | undefined;
    switchLead: boolean;
  }) => void;
  onClose: () => void;
}

const AGENT_TABS: AgentId[] = ["claude", "codex", "agy"];

export const ModelPicker: React.FC<ModelPickerProps> = ({
  initialAgent,
  currentModels,
  currentEfforts,
  onApply,
  onClose,
}) => {
  const [tabIdx, setTabIdx] = useState<number>(() =>
    Math.max(0, AGENT_TABS.indexOf(initialAgent))
  );
  const activeTab = AGENT_TABS[tabIdx];
  const choices = (agent: AgentId) => {
    const items = MODEL_CATALOG[agent];
    const id = currentModels[agent];
    if (!id || items.some(p => p.id.toLowerCase() === id.toLowerCase())) return items;
    return [...items, { agent, id, label: "自定义模型", description: "当前配置", aliases: [] }];
  };
  const presets = choices(activeTab);

  const [cursorByAgent, setCursorByAgent] = useState<Record<AgentId, number>>(() => {
    const initCursor = (ag: AgentId) => {
      const cur = currentModels[ag];
      if (!cur) return 0;
      const idx = choices(ag).findIndex(
        (p) => p.id.toLowerCase() === cur.toLowerCase()
      );
      return idx >= 0 ? idx : 0;
    };
    return {
      claude: initCursor("claude"),
      codex: initCursor("codex"),
      agy: initCursor("agy"),
    };
  });

  const [draftEfforts, setDraftEfforts] = useState<
    Record<AgentId, EffortLevel | undefined>
  >(() => ({ ...currentEfforts }));

  const cursor = cursorByAgent[activeTab] ?? 0;
  const activeEffort = draftEfforts[activeTab];

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      onClose();
      return;
    }

    if (key.leftArrow) {
      setTabIdx((prev) => (prev - 1 + AGENT_TABS.length) % AGENT_TABS.length);
      return;
    }

    if (key.rightArrow || key.tab) {
      setTabIdx((prev) => (prev + 1) % AGENT_TABS.length);
      return;
    }

    if (input === "1" || input === "2" || input === "3") {
      setTabIdx(Number(input) - 1);
      return;
    }

    if (key.upArrow) {
      setCursorByAgent((prev) => ({
        ...prev,
        [activeTab]: (cursor - 1 + presets.length) % presets.length,
      }));
      return;
    }

    if (key.downArrow) {
      setCursorByAgent((prev) => ({
        ...prev,
        [activeTab]: (cursor + 1) % presets.length,
      }));
      return;
    }

    if (input.toLowerCase() === "e") {
      const curEffId = activeEffort ?? "default";
      const idx = EFFORT_LEVELS.findIndex((x) => x.id === curEffId);
      const nextItem = EFFORT_LEVELS[(idx + 1) % EFFORT_LEVELS.length];
      setDraftEfforts((prev) => ({
        ...prev,
        [activeTab]: nextItem.id === "default" ? undefined : nextItem.id,
      }));
      return;
    }

    if (key.return || input === " ") {
      const chosen = presets[cursor];
      const modelVal = chosen.id === "default" ? undefined : chosen.id;
      onApply({
        agent: activeTab,
        model: modelVal,
        effort: activeEffort,
        switchLead: key.return,
      });
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor="cyan"
      paddingX={1}
      marginBottom={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          ✦ 选择客户端具体模型与推理强度 (/model)
        </Text>
        <Text dimColor>←/→ 切换客户端 · ↑/↓ 选模型 · E 切换推理强度 · Esc 关闭</Text>
      </Box>

      <Box marginTop={1} marginBottom={1}>
        {AGENT_TABS.map((ag, i) => {
          const isSelected = i === tabIdx;
          const meta = AGENT_META[ag];
          const curMod = currentModels[ag] ?? "default";
          return (
            <Box key={ag} marginRight={3}>
              <Text
                bold={isSelected}
                inverse={isSelected}
                color={isSelected ? meta.badgeColor : "gray"}
              >
                {` [${i + 1}] ${meta.name} (${curMod}) `}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box flexDirection="column">
        {presets.map((preset, idx) => {
          const isHighlighted = idx === cursor;
          const curMod = currentModels[activeTab];
          const isActive =
            (preset.id === "default" && !curMod) ||
            (curMod !== undefined && curMod.toLowerCase() === preset.id.toLowerCase());

          return (
            <Box key={preset.id}>
              <Text color={isHighlighted ? "cyan" : undefined} bold={isHighlighted}>
                {isHighlighted ? "❯ " : "  "}
              </Text>
              <Text color={isActive ? "green" : undefined}>
                {isActive ? "● " : "○ "}
              </Text>
              <Text bold={isHighlighted} color={isHighlighted ? "white" : undefined}>
                {preset.label.padEnd(26, " ")}
              </Text>
              <Text color="yellow">
                {preset.id === "default"
                  ? "".padEnd(20, " ")
                  : `[${preset.id}]`.padEnd(20, " ")}
              </Text>
              <Text dimColor>{preset.description}</Text>
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1} justifyContent="space-between" flexWrap="wrap">
        <Box>
          <Text bold>当前推理强度 (按 E 切换): </Text>
          {EFFORT_LEVELS.map((lvl) => {
            const selected = (activeEffort ?? "default") === lvl.id;
            return (
              <Text
                key={lvl.id}
                bold={selected}
                color={selected ? "magenta" : "gray"}
              >
                {selected ? ` [${lvl.label}] ` : ` ${lvl.label} `}
              </Text>
            );
          })}
        </Box>
        <Text dimColor>
          Enter 确认并设为主控 │ Space 仅更新该端模型 │ 也可直接输入 /model {"<任意模型ID>"}
        </Text>
      </Box>
    </Box>
  );
};
