import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { EFFORT_LEVELS, MODEL_CATALOG } from "../models.js";
import { AGENT_META, type AgentId, type EffortLevel } from "../types.js";

export interface ModelPickerProps {
  initialAgent: AgentId;
  enabled?: AgentId[];
  allows?: (id: AgentId, model: string) => boolean;
  refresh?: () => Promise<string>;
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

const DEFAULT_TABS: AgentId[] = ["claude", "codex", "agy"];

export const ModelPicker: React.FC<ModelPickerProps> = ({
  initialAgent, enabled: AGENT_TABS = DEFAULT_TABS, allows, refresh,
  currentModels,
  currentEfforts,
  onApply,
  onClose,
}) => {
  const [message, setMessage] = useState("");
  const [tabIdx, setTabIdx] = useState<number>(() =>
    Math.max(0, AGENT_TABS.indexOf(initialAgent))
  );
  const activeTab = AGENT_TABS[tabIdx];
  const choices = (agent: AgentId) => {
    const items = MODEL_CATALOG[agent].filter(p => !allows || allows(agent, p.id));
    const id = currentModels[agent];
    if (!id || (allows && !allows(agent, id)) || items.some(p => p.id.toLowerCase() === id.toLowerCase())) return items;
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

  const cursor = Math.min(cursorByAgent[activeTab] ?? 0, presets.length - 1);
  const selected = presets[cursor];
  const levels = selected.levels?.length ? selected.levels :
    activeTab === "agy" && /carbon|claude/.test(selected.id) ? ["low", "medium", "high"] :
    activeTab === "agy" && selected.id.startsWith("gemini") ? ["low", "medium", "high", "xhigh"] : undefined;
  const efforts = EFFORT_LEVELS.filter(l => !levels || l.id === "default" || levels.includes(l.id));
  const activeEffort = efforts.some(l => l.id === draftEfforts[activeTab]) ? draftEfforts[activeTab] : undefined;
  const start = Math.max(0, Math.min(cursor - 4, presets.length - 9));

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      onClose();
      return;
    }

    if (input.toLowerCase() === "r" && refresh && message !== "刷新中…") {
      setMessage("刷新中…");
      const ids = AGENT_TABS.map(agent => [agent, choices(agent)[cursorByAgent[agent]]?.id] as const);
      void refresh().then(note => {
        const updated = { ...cursorByAgent };
        let missing = false;
        for (const [agent, id] of ids) {
          const index = choices(agent).findIndex(p => p.id === id);
          if (index < 0) missing = true;
          updated[agent] = Math.max(0, index);
        }
        setCursorByAgent(updated);
        setMessage(missing ? "部分模型已下架，请重新选择" : note);
      }, () => setMessage("刷新失败，已保留旧列表"));
      return;
    }
    if (message === "刷新中…") return;
    if (key.leftArrow) {
      setTabIdx((prev) => (prev - 1 + AGENT_TABS.length) % AGENT_TABS.length);
      return;
    }

    if (key.rightArrow || key.tab) {
      setTabIdx((prev) => (prev + 1) % AGENT_TABS.length);
      return;
    }

    if (input === "1" || input === "2" || input === "3") {
      if (Number(input) <= AGENT_TABS.length) setTabIdx(Number(input) - 1);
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
      const idx = efforts.findIndex((x) => x.id === curEffId);
      const nextItem = efforts[(idx + 1) % efforts.length];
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
        model: currentModels[activeTab]?.toLowerCase() === modelVal?.toLowerCase() ? currentModels[activeTab] : modelVal,
        effort: draftEfforts[activeTab],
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
        {presets.slice(start, start + 9).map((preset, offset) => {
          const idx = start + offset;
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

      <Text dimColor>{cursor + 1}/{presets.length} · {selected.source ?? "预设 / 自定义"} · R 刷新</Text>
      {message && <Text dimColor>{message}</Text>}
      <Box marginTop={1} justifyContent="space-between" flexWrap="wrap">
        <Box>
          <Text bold>当前推理强度 (按 E 切换): </Text>
          {efforts.map((lvl) => {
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
