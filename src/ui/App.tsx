import { queueCommand } from "../orchestrator/queue.js";
import { mergeTeam } from "../orchestrator/merge.js";
import { executionId } from "../orchestrator/plans.js";
import { AgentPicker } from "./AgentPicker.js";
import { AGENTS, editRoster, splitSelection, type Selection } from "../agents.js";
import { routeAuto, describeRoute } from "../orchestrator/auto.js";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box, Text, useInput, useApp } from "ink";
import { SLASH_COMMANDS } from "../commands.js";
import type { ProjectAccess } from "../project-access.js";
import { WorkspaceHistory } from "../orchestrator/workspace-history.js";
import { cleanTeam } from "../orchestrator/team-clean.js";
import { loadConfig, saveUserPreferences as persistPreferences } from "../config.js";
import { registerMcpInAntigravityGlobalConfig } from "../mcp/subagent-config.js";
import {
  formatModelBadge,
  MODEL_CATALOG,
  parseEffortLevel,
  resolveModelInput,
} from "../models.js";
import {
  OrchestratorEngine,
  parsePromptRouting,
} from "../orchestrator/engine.js";
import { formatResetTime } from "../providers/quota.js";
import { addUsage, formatUsage } from "../providers/usage.js";
import { padDisplay } from "./text-width.js";
import { watch } from "node:fs";
import { dirname, resolve } from "node:path";
import { detectGitBranch, runGit } from "../orchestrator/worktree.js";
import {
  AGENT_META,
  type AgentId,
  type AgentLiveStatus,
  type EffortLevel,
  type PermissionMode,
  type ProviderHealth,
  type RunTurnResult,
  type StreamEvent,
  type TimelineItem,
  type TurnUsage,
} from "../types.js";
import { HeaderBar } from "./HeaderBar.js";
import { ModelPicker } from "./ModelPicker.js";
import { PromptInput } from "./PromptInput.js";
import { TimelineView } from "./TimelineView.js";
import { TeamPanel } from "./TeamPanel.js";
import { initialProgress, teamSummary, updateProgress, type TeamProgress } from "./team-progress.js";
import type { TeamEvent } from "../orchestrator/team-events.js";

function createInitialLiveStatuses(): Record<AgentId, AgentLiveStatus> {
  return {
    claude: { agent: "claude", state: "idle" },
    codex: { agent: "codex", state: "idle" },
    agy: { agent: "agy", state: "idle" },
  };
}

export interface AppProps {
  access: ProjectAccess;
  cwd: string;
  engine: OrchestratorEngine;
}

export const App: React.FC<AppProps> = ({ cwd, engine, access }) => {
  const { exit } = useApp();
  const [leadAgent, setLeadAgent] = useState<AgentId>(engine.getLeadAgent());
  const [mode, setMode] = useState<PermissionMode>(engine.getMode());
  const [useWorktree, setUseWorktree] = useState<boolean>(engine.getUseWorktree());
  const [enableSubagents, setEnableSubagents] = useState<boolean>(
    engine.getEnableSubagents()
  );
  const [models, setModels] = useState<Record<AgentId, string | undefined>>(() =>
    engine.getAllModels()
  );
  const [efforts, setEfforts] = useState<Record<AgentId, EffortLevel | undefined>>(() =>
    engine.getAllEfforts()
  );
  const [showAgents, setShowAgents] = useState(false);
  const [enabled, setEnabled] = useState(() => engine.getEnabledAgents());
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [gitBranch, setGitBranch] = useState<string | undefined>(() => detectGitBranch(cwd));
  const [health, setHealth] = useState<Record<AgentId, ProviderHealth> | undefined>();
  const [isBusy, setIsBusy] = useState(false);
  useEffect(() => {
    if (!isBusy) { setGitBranch(detectGitBranch(cwd)); setLeadAgent(engine.getLeadAgent()); }
  }, [cwd, isBusy]);
  useEffect(() => {
    const head = runGit(cwd, ["rev-parse", "--git-path", "HEAD"]);
    if (!head.ok || !head.stdout) return;
    try {
      const watcher = watch(dirname(resolve(cwd, head.stdout)), { persistent: false }, (_, file) => {
        if (file === "HEAD") setGitBranch(detectGitBranch(cwd));
      });
      watcher.on("error", () => watcher.close());
      return () => watcher.close();
    } catch { /* Fall back to refreshing after a turn. */ }
  }, [cwd]);
  const [team, setTeam] = useState<TeamProgress>();
  const [stopping, setStopping] = useState(false);
  const lastTeamSummary = useRef<string>();
  const [liveStatuses, setLiveStatuses] = useState<Record<AgentId, AgentLiveStatus>>(
    createInitialLiveStatuses
  );
  const [timeline, setTimeline] = useState<TimelineItem[]>(() => [
    {
      id: "welcome-0",
      role: "system",
      content:
        "欢迎使用 XAgent CLI！输入 /model 选择模型，/help 查看指令。\n" + access.status() + "\n/sessions 查看本地会话 · /session off 关闭本窗口自动保存并开启新会话。",
      timestamp: Date.now(),
    },
  ]);

  const abortRef = useRef<AbortController | null>(null);
  const idCounter = useRef(1);

  const [pending, setPending] = useState<string>();
  const [seed, setSeed] = useState<{ text: string }>();
  const expanded = useRef<string>();
  const [queueSummary,setQueueSummary]=useState("");
  const [meter, setMeter] = useState("");
  useEffect(() => {
    if (!isBusy) return;
    const update = () => setMeter(engine.budget?.label() ?? "");
    update();
    const timer = setInterval(update, 500);
    return () => clearInterval(timer);
  }, [engine,isBusy]);
  // Ink Static indexes into an append-only list. Rotate only past a rendered item
  // and remount Static with the new first key so queued messages are never dropped.
  const printed = useRef<string>();
  useLayoutEffect(() => { printed.current = timeline.at(-1)?.id; }, [timeline]);
  const appendTimeline = useCallback((item: Omit<TimelineItem, "id" | "timestamp">) => {
    if (item.role === "assistant" && !item.isError && item.content.length > 3000) {
      expanded.current = item.content;
      item = { ...item, content: item.content.slice(0,1400) + "\n… 中间内容已折叠，/expand 展开最近一条 …\n" + item.content.slice(-1000) };
    }
    const id = "msg-" + ++idCounter.current;
    const timestamp = Date.now();
    const lastPrinted = printed.current;
    setTimeline((prev) => [
      ...(prev.length >= 64 ? prev.slice(prev.findIndex(i => i.id === lastPrinted) + 1) : prev),
      {
        ...item,
        id, timestamp,
      },
    ]);
  }, []);

  const saveUserPreferences = useCallback((patch: Parameters<typeof persistPreferences>[0]) => {
    try {
      persistPreferences(patch);
    } catch (error) {
      appendTimeline({
        role: "system", isError: true,
        content: `偏好仅在本次会话生效，保存失败。\n${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, [appendTimeline]);

  const applyAgents = useCallback((ids: AgentId[]) => {
    const personal = loadConfig(cwd, false);
    const hidden = (personal.enabledAgents ?? AGENTS).filter(id => !enabled.includes(id) && !ids.includes(id));
    engine.setEnabledAgents(ids);
    setEnabled([...ids]);
    setLeadAgent(engine.getLeadAgent());
    setShowAgents(false);
    setHealth(undefined);
    saveUserPreferences({ enabledAgents: [...ids, ...hidden], defaultAgent: hidden.includes(personal.defaultAgent) ? personal.defaultAgent : engine.getLeadAgent() });
    appendTimeline({ role: "system", content: engine.agentReport() });
  }, [engine, enabled, cwd, saveUserPreferences, appendTimeline]);

  useEffect(() => {
    let stale = false;
    void engine.checkAllHealth().then((h) => {
      if (stale || Object.keys(engine.getPausedAgents()).length) return;
      setHealth(h);
      // Auto-pick an available lead agent if default is unavailable
      const current = engine.getLeadAgent();
      if (!h[current].available) {
        const firstReady = enabled.find(
          (id) => h[id].available
        );
        if (firstReady) {
          engine.setLeadAgent(firstReady);
          setLeadAgent(firstReady);
        }
      }
    }).catch(err => { if (!stale) reportError(err); });
    return () => { stale = true; };
  }, [engine, enabled]);

  const handleStreamEvent = useCallback((ev: StreamEvent) => {
    if (ev.type === "thinking" && ev.text.trim().startsWith("[xagent]")) {
      appendTimeline({ role: "system", content: ev.text.trim().slice(8).trim() });
    }
    setLiveStatuses((prev) => {
      const cur = prev[ev.agent];
      if (ev.type === "init") {
        return {
          ...prev,
          [ev.agent]: {
            agent: ev.agent,
            state: "thinking",
            previewText: "",
            startedAt: Date.now(),
          },
        };
      }
      if (ev.type === "thinking") {
        return {
          ...prev,
          [ev.agent]: {
            ...cur,
            state: "thinking",
            startedAt: cur.startedAt ?? Date.now(),
            previewText: ((cur.previewText || "") + ev.text).slice(-2000),
          },
        };
      }
      if (ev.type === "tool_call") {
        return {
          ...prev,
          [ev.agent]: {
            ...cur,
            state: "tool",
            startedAt: cur.startedAt ?? Date.now(),
            detail: `${ev.toolName}${ev.summary ? ` (${ev.summary})` : ""}`,
            toolResult: undefined,
          },
        };
      }
      if (ev.type === "tool_result") {
        return {
          ...prev,
          [ev.agent]: {
            ...cur,
            state: "tool",
            startedAt: cur.startedAt ?? Date.now(),
            // Results without a preceding call (e.g. permission denials) still get a label.
            detail: cur.detail ?? ev.toolName,
            toolResult: { summary: ev.summary, isError: ev.isError === true },
          },
        };
      }
      if (ev.type === "text") {
        return {
          ...prev,
          [ev.agent]: {
            ...cur,
            state: "streaming",
            startedAt: cur.startedAt ?? Date.now(),
            previewText: ((cur.previewText || "") + ev.text).slice(-2000),
          },
        };
      }
      if (ev.type === "done" || ev.type === "error") {
        return {
          ...prev,
          [ev.agent]: {
            agent: ev.agent,
            state: ev.type === "done" ? "done" : "error",
            durationMs: ev.type === "done" ? ev.durationMs : undefined,
          },
        };
      }
      return prev;
    });
  }, [appendTimeline]);

  const handleAgentResult = useCallback(
    (res: RunTurnResult, workflowTag?: string) => {
      appendTimeline({
        role: "assistant",
        agent: res.agent,
        modelUsed: res.modelUsed,
        workflowTag,
        content: res.ok ? res.text : [res.text, res.error || "执行失败"].filter(Boolean).join("\n\n"),
        toolCount: res.toolCalls?.length,
        toolErrors: res.toolCalls?.filter(t => t.isError).length,
        toolCalls: res.toolCalls?.slice(-5).map(({ toolName, summary, isError }) => ({
          toolName, summary: summary.slice(0, 500), isError,
        })),
        durationMs: res.durationMs,
        usage: res.usage,
        isError: !res.ok,
      });
    },
    [appendTimeline]
  );

  const handleSystemNote = useCallback(
    (note: string, workflowTag?: string) => {
      appendTimeline({
        role: "system",
        workflowTag,
        content: note,
      });
    },
    [appendTimeline]
  );

  const reportError = useCallback((error: unknown) => {
    appendTimeline({ role: "system", isError: true, content: error instanceof Error ? error.message : String(error) });
  }, [appendTimeline]);

  const handleToggleMode = useCallback(() => {
    const next: PermissionMode = mode === "write" ? "readonly" : "write";
    try { engine.setMode(next); } catch (error) { reportError(error); return; }
    setMode(next);
    appendTimeline({
      role: "system",
      content: `已切换权限模式为: ${
        next === "write" ? "WRITE (允许读写与运行命令)" : "READONLY (只读规划与安全审查)"
      }`,
    });
  }, [appendTimeline, engine, mode, reportError]);

  const handleCancelBusy = useCallback(() => {
    if (abortRef.current) {
      // Keep input locked until subprocesses and checkpoint writes finish.
      setStopping(true);
      abortRef.current.abort();
    }
  }, []);

  const handleExit = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    void engine.resetAllSessions().finally(() => {
      exit();
    });
  }, [engine, exit]);

  useEffect(() => {
    process.once("SIGHUP", handleExit);
    process.once("SIGTERM", handleExit);
    process.stdin.once("end", handleExit);
    return () => {
      process.off("SIGHUP", handleExit);
      process.off("SIGTERM", handleExit);
      process.stdin.off("end", handleExit);
      abortRef.current?.abort();
    };
  }, [handleExit]);

  const runSlashCommand = useCallback(
    async (raw: string) => {
      let literalPlan = false;
      let previewTeam = false;
      if (/^\/team\s/i.test(raw.trim())) {
        let literal = false;
        raw = raw.replace(/\S+/g, token => {
          if (token === "--") literal = true;
          if (!literal && token === "--preview") { previewTeam = true; return ""; }
          return token;
        });
      }
      const [cmdName, ...restTokens] = raw.trim().split(/\s+/);
      let argText = restTokens.join(" ").trim();
      let cmd = cmdName.toLowerCase();
      if (cmd==="/queue" || cmd==="/fix") argText=raw.trim().slice(cmdName.length).trim();
      let selection: Selection = {};
      if (["/fix", "/review", "/council", "/team", "/plan"].includes(cmd)) {
        const group = splitSelection(restTokens);
        selection = group.selection;
        const clean = cmd === "/team" && group.rest[0] === "clean" && (group.rest.length === 1 || group.rest[1].startsWith("-"));
        if (clean && previewTeam) throw Error("清理不支持任务预览。");
        if (clean && (selection.agents || selection.preset)) throw Error("清理不支持助手选择。");
        const stop = group.rest.indexOf("--");
        literalPlan = cmd === "/plan" && stop === 0;
        if (!clean && cmd!=="/review" && cmd!=="/fix" && group.rest.slice(0, stop < 0 ? undefined : stop).some(t => t.startsWith("--")))
          throw Error("未知选项，请使用 --agents 或 --preset，正文以 -- 分隔。");
        const offset = 1 + restTokens.length - group.rest.length + Number(group.rest[0] === "--");
        const start = [...raw.matchAll(/\S+/g)][offset]?.index;
        argText = start === undefined ? "" : raw.slice(start).trimEnd();
        if (cmd==="/review" && stop===0 && argText.startsWith("--")) argText="用户范围："+argText;
        if (stop > 0) argText = argText.replace(/(^|\s)--(?:[ \t]|$|(?=\s))/, "$1").trimEnd();
      }
      if (cmd === "/merge") {
        appendTimeline({ role: "system", content: mergeTeam(access,restTokens,engine.getMode() === "write") });
        return;
      }
      if (cmd === "/sessions" || cmd === "/session") {
        if (cmd === "/sessions" && argText) throw Error("管理会话请用 /session。");
        setIsBusy(true);
        try {
          const before = engine.sessions.generation;
          const content = await engine.sessions.command(argText);
          if (before !== engine.sessions.generation) {
            expanded.current = undefined;
            setTimeline([]);
          }
          appendTimeline({ role: "system", content });
        } finally { setIsBusy(false); }
        return;
      }
      if (literalPlan && !argText) throw Error("请在 /plan -- 后输入规划正文。");
      const draft = cmd === "/plan" && !literalPlan ? executionId(argText) : undefined;
      if (cmd === "/quota") {
        if (argText) throw Error("用法 /quota");
        appendTimeline({role:"system",content:await engine.quotaReport()});
        return;
      }
      if (cmd === "/fix" || cmd === "/plan" && !draft) {
        const controller = new AbortController();
        abortRef.current = controller;
        setIsBusy(true);
        try {
          const result = await engine.withAgents(selection, () => cmd==="/fix" ?
            engine.fixCommand(argText,{ onSystemNote: handleSystemNote, onStreamEvent: handleStreamEvent },controller.signal) :
            engine.planCommand(argText,
            { onSystemNote: handleSystemNote, onStreamEvent: handleStreamEvent }, controller.signal,literalPlan));
          appendTimeline({ role: "system", content: result.content });
          setPending(result.pending);
        } finally {
          setLiveStatuses(createInitialLiveStatuses());
          setIsBusy(false);
          abortRef.current = null;
        }
        return;
      }
      if (draft) cmd = "/team";
      if (previewTeam) {
        const content = engine.withAgents(selection, () => engine.previewTeam(argText));
        appendTimeline({ role: "system", content });
        setPending(raw.trim());
        return;
      }
      if (cmd === "/expand") {
        appendTimeline({ role: "system", content: expanded.current ?? "暂无折叠回复。" });
        return;
      }
      if (cmd === "/budget" || (cmd === "/usage" && argText)) {
        appendTimeline({ role: "system", content: cmd === "/budget" ? engine.budget.command(argText) : engine.history(argText) });
        return;
      }
      const auto = /^(?:(claude|codex|agy|antigravity) )?auto$/i.exec(argText);
      if ((cmd === "/model" || cmd === "/effort") && auto) {
        const target = (auto[1]?.toLowerCase().replace("antigravity","agy") ?? leadAgent) as AgentId;
        engine.setAuto(cmd === "/model" ? "model" : "effort", target);
        appendTimeline({ role: "system", content: target + " 已启用 " + cmd + " auto（本次会话）。" });
        return;
      }
      if (cmd === "/agents") {
        if (!argText) { setShowAgents(true); return; }
        if (restTokens[0] === "resume") {
          const id = restTokens[1] as AgentId;
          if (restTokens.length !== 2 || !AGENTS.includes(id)) throw Error("用法：/agents resume <助手>");
          engine.resumeAgent(id);
          setHealth(await engine.checkAllHealth(true));
          appendTimeline({ role: "system", content: engine.agentReport() });
          return;
        }
        if (argText === "list") { appendTimeline({ role: "system", content: engine.agentReport() }); return; }
        applyAgents(editRoster(enabled, restTokens));
        return;
      }
      if (cmd === "/auto") {
        const body = raw.trim().slice(cmdName.length).trim();
        let preview = false;
        let literal = false;
        argText = body.replace(/\S+/g, token => {
          if (literal) return token;
          if (token === "--") { literal = true; return ""; }
          if (token === "--preview") { preview = true; return ""; }
          if (token.startsWith("--")) throw Error("未知选项：" + token);
          return token;
        }).trim();
        if (!argText) throw new Error("用法：/auto [--preview] <任务>");
        const route = routeAuto(argText);
        appendTimeline({ role: "system", content: describeRoute(route) });
        if (preview) return;
        if (route.mode === "write" && mode !== "write") throw new Error("当前只读，请先确认 /permissions 和 /mode。");
        if (route.kind === "ask") {
          const controller = new AbortController();
          abortRef.current = controller;
          setIsBusy(true);
          try {
            await engine.runSingleTurn(await engine.autoAgent(argText, controller.signal), argText, {
              onStreamEvent: handleStreamEvent, onSystemNote: handleSystemNote, onAgentResult: handleAgentResult,
            }, controller.signal, { readonly: route.mode === "readonly" });
          } finally {
            setMode(engine.getMode());
            setLiveStatuses(createInitialLiveStatuses());
            setIsBusy(false);
            abortRef.current = null;
          }
          return;
        }
        cmd = "/" + route.kind;
      }

      if (cmd === "/permissions" || cmd === "/trust") {
        const status = cmd === "/trust" ? access.change(argText) : access.status();
        if (cmd === "/trust" && argText === "once") {
          engine.setMode("write");
          setMode("write");
        }
        if (cmd === "/trust" && argText === "revoke") {
          engine.setMode("readonly");
          engine.setEnableSubagents(false);
          setMode("readonly");
          setEnableSubagents(false);
          appendTimeline({ role: "system", content: "已撤销项目信任，正在关闭当前会话。" });
          // Discard any adapters initialized from trusted project configuration.
          handleExit();
          return;
        }
        appendTimeline({ role: "system", content: status +
          `\n模式 ${engine.getMode().toUpperCase()} · 子代理 ${enableSubagents ? "开" : "关"} · Worktree ${useWorktree ? "开" : "关"}` +
          (argText === "allow" ? "\n当前模式不变，可执行 /mode write。重启后加载项目配置。" : "") });
        return;
      }
      if (cmdName.toLowerCase() === "/team" && restTokens[0] === "clean" && (restTokens.length === 1 || restTokens[1].startsWith("-"))) {
        if (argText !== "clean" && !/^clean --confirm [a-f0-9]{12}$/.test(argText)) {
          throw new Error("用法：/team clean [--confirm 清理码]");
        }
        const once = access.singleUse;
        try {
          appendTimeline({ role: "system", content: cleanTeam(access, mode === "write", restTokens[2]) });
        } finally {
          if (once && !access.singleUse) {
            engine.setMode("readonly");
            setMode("readonly");
          }
        }
        return;
      }
      if (cmd === "/diff" || cmd === "/undo") {
        const history = new WorkspaceHistory(access);
        if (cmd === "/undo" && argText && argText !== "list") {
          if (!/^--confirm [a-f0-9]{12}$/.test(argText)) throw new Error("请先运行 /undo 获取确认 ID。");
          if (mode !== "write") throw new Error("只读模式不可撤销，请先使用 /trust once 或在已信任项目中切换到 WRITE。");
        }
        const once = access.singleUse;
        try {
          const content = cmd === "/diff" ? history.diff(argText) : argText === "list" ? history.list() : history.undo(restTokens[1]);
          appendTimeline({ role: "system", content });
        } finally {
          if (once && !access.singleUse) {
            engine.setMode("readonly");
            setMode("readonly");
          }
        }
        return;
      }

      if (cmd === "/help") {
        const lines = SLASH_COMMANDS.map(
          (c) => `  ${c.usage.padEnd(28, " ")} ${c.description}`
        );
        lines.push(
          "\n快捷点名与单轮指定模型语法:",
          "  @claude <消息>               单轮指定 Claude Code 执行",
          "  @claude:opus-5.5 <消息>      单轮指定 Claude Opus 5.5 执行",
          "  @codex:astra <消息>          单轮指定 Codex GPT-6 Astra 执行",
          "  @agy:carbon <消息>           单轮指定 Antigravity Gemini 4 Carbon 执行",
          "  @all <消息>                  已启用助手并行会诊并由主控汇总结论"
        );
        appendTimeline({ role: "system", content: `可用命令列表:\n${lines.join("\n")}` });
        return;
      }

      if (cmd === "/exit" || cmd === "/quit") {
        handleExit();
        return;
      }

      if (cmd === "/clear") {
        setIsBusy(true);
        try {
          engine.sessions?.detach();
          await engine.resetAllSessions();
        } finally { setIsBusy(false); }
        expanded.current = undefined;
        setTimeline([]);
        appendTimeline({
          role: "system",
          content: "已清空共享上下文黑板，并重置可用助手的会话。",
        });
        return;
      }

      if (cmd === "/doctor") {
        appendTimeline({ role: "system", content: "正在检测本地官方客户端与订阅环境..." });
        const [h, quotas] = await Promise.all([engine.checkAllHealth(true), engine.getQuotaSummaries()]);
        setHealth(h);
        const report = (["claude", "codex", "agy"] as AgentId[])
          .map((id) => {
            const item = h[id];
            const icon = item.available ? "✔" : "✖";
            const pathLine = item.binaryPath ? `\n    路径: ${item.binaryPath}` : "";
            const hintLine = item.setupHint ? `\n    指引: ${item.setupHint}` : "";
            const quota = quotas[id];
            const quotaLine = quota ? `\n    额度: ${quota.split("\n").join("\n          ")}` : "";
            return `  ${icon} ${AGENT_META[id].name} (${item.backend}): ${item.readyMessage}${pathLine}${hintLine}${quotaLine}`;
          })
          .join("\n\n");
        appendTimeline({
          role: "system",
          workflowTag: "doctor",
          content: `环境自检报告:\n\n${report}`,
        });
        return;
      }

      if (cmd === "/agent") {
        const target = argText.toLowerCase();
        const mapped: AgentId | undefined =
          target === "claude"
            ? "claude"
            : target === "codex"
            ? "codex"
            : target === "agy" || target === "antigravity"
            ? "agy"
            : undefined;
        if (!mapped) {
          appendTimeline({
            role: "system",
            isError: true,
            content: "用法: `/agent claude` | `/agent codex` | `/agent agy`",
          });
          return;
        }
        engine.setLeadAgent(mapped);
        setLeadAgent(mapped);
        saveUserPreferences({ defaultAgent: mapped });
        appendTimeline({
          role: "system",
          content: `已将默认主控 Agent 切换为 ${AGENT_META[mapped].name} (${formatModelBadge(
            mapped,
            models[mapped],
            efforts[mapped]
          )})。`,
        });
        return;
      }

      if (cmd === "/models" && !["","refresh","list"].includes(argText.toLowerCase())) throw Error("用法：/models [list|refresh]");
      if (cmd === "/model" || cmd === "/models") {
        if (!argText) {
          setShowModelPicker(true);
          return;
        }

        if (argText.toLowerCase() === "refresh") {
          appendTimeline({ role: "system", content: await engine.refreshModels() });
          return;
        }
        if (argText.toLowerCase() === "list") {
          const listLines = enabled.map((ag) => {
            const items = MODEL_CATALOG[ag]
              .filter((p) => p.id !== "default" && engine.allowsModel(ag, p.id))
              .map((p) => `    - ${p.label.padEnd(24, " ")} ID: ${p.id} (别名: ${p.aliases.join(", ") || "无"})`)
              .join("\n");
            return `  [${AGENT_META[ag].name}] 当前: ${formatModelBadge(ag, models[ag], efforts[ag])}\n${items}`;
          });
          appendTimeline({
            role: "system",
            workflowTag: "model",
            content: `预设模型清单（也可直接输入任意新模型 ID）:\n\n${listLines.join("\n\n")}`,
          });
          return;
        }

        const firstTok = restTokens[0]?.toLowerCase();
        const explicitAg: AgentId | undefined =
          firstTok === "claude"
            ? "claude"
            : firstTok === "codex"
            ? "codex"
            : firstTok === "agy" || firstTok === "antigravity"
            ? "agy"
            : undefined;

        const modelQuery = explicitAg ? restTokens.slice(1).join(" ").trim() : argText;
        if (!modelQuery) {
          setShowModelPicker(true);
          return;
        }

        const resolved = resolveModelInput(modelQuery, explicitAg);
        const targetAgent = resolved.agent ?? leadAgent;

        engine.setAgentModel(targetAgent, resolved.modelId);
        const nextModels = engine.getAllModels();
        setModels(nextModels);

        if (!explicitAg && resolved.agent && resolved.agent !== leadAgent) {
          engine.setLeadAgent(targetAgent);
          setLeadAgent(targetAgent);
          saveUserPreferences({
            defaultAgent: targetAgent,
            models: { [targetAgent]: resolved.modelId },
          });
          appendTimeline({
            role: "system",
            workflowTag: "model",
            content: `已将 ${AGENT_META[targetAgent].name} 模型设为 [${resolved.displayLabel}]，并自动切换为主控 Agent（已保存配置）。`,
          });
        } else {
          saveUserPreferences({ models: { [targetAgent]: resolved.modelId } });
          appendTimeline({
            role: "system",
            workflowTag: "model",
            content: `已将 ${AGENT_META[targetAgent].name} 模型设为 [${resolved.displayLabel}]（已保存配置）。`,
          });
        }
        return;
      }

      if (cmd === "/effort") {
        if (!argText) {
          appendTimeline({
            role: "system",
            content: `当前推理强度: Claude=${efforts.claude ?? "default"}, Codex=${
              efforts.codex ?? "default"
            }, Antigravity=${efforts.agy ?? "default"}\n用法: \`/effort <low|medium|high|xhigh|max|default>\` 或 \`/effort <claude|codex|agy> <level>\``,
          });
          return;
        }

        const firstTok = restTokens[0]?.toLowerCase();
        const explicitAg: AgentId | undefined =
          firstTok === "claude"
            ? "claude"
            : firstTok === "codex"
            ? "codex"
            : firstTok === "agy" || firstTok === "antigravity"
            ? "agy"
            : undefined;

        const levelRaw = explicitAg ? restTokens.slice(1).join(" ") : argText;
        const parsed = parseEffortLevel(levelRaw);
        if (!parsed) {
          appendTimeline({
            role: "system",
            isError: true,
            content:
              "无效的推理强度。可选值: `low` | `medium` | `high` | `xhigh` | `max` | `default`",
          });
          return;
        }

        const targetAgent = explicitAg ?? leadAgent;
        const val = parsed === "default" ? undefined : parsed;
        engine.setAgentEffort(targetAgent, val);
        setEfforts(engine.getAllEfforts());
        saveUserPreferences({ efforts: { [targetAgent]: val } });
        appendTimeline({
          role: "system",
          workflowTag: "effort",
          content: `已将 ${AGENT_META[targetAgent].name} 推理强度设为: ${parsed.toUpperCase()}`,
        });
        return;
      }

      if (cmd === "/mode") {
        if (argText && !["readonly", "plan", "write"].includes(argText)) throw new Error("用法：/mode [readonly|write]");
        const next: PermissionMode =
          argText === "readonly" || argText === "plan"
            ? "readonly"
            : argText === "write"
            ? "write"
            : mode === "write"
            ? "readonly"
            : "write";
        engine.setMode(next);
        setMode(next);
        appendTimeline({
          role: "system",
          content: `当前权限模式: ${next.toUpperCase()}`,
        });
        return;
      }

      if (cmd === "/scheduler") {
        appendTimeline({ role: "system", content: argText ? engine.schedulerStatus(argText.toLowerCase()) : engine.schedulerReport() });
        return;
      }
      if (cmd === "/worktree") {
        if (argText && !["on", "off"].includes(argText)) throw new Error("用法：/worktree [on|off]");
        const next =
          argText === "on"
            ? true
            : argText === "off"
            ? false
            : !useWorktree;
        engine.setUseWorktree(next);
        setUseWorktree(next);
        appendTimeline({
          role: "system",
          content: `/team 模式 Git Worktree 并发隔离已设为: ${next ? "ON" : "OFF"}`,
        });
        return;
      }

      if (cmd === "/subagents" || cmd === "/subagent") {
        const lowerArg = argText.toLowerCase();
        if (!access.trusted && lowerArg !== "off") throw new Error("启用或安装子代理前请先信任项目。");
        if (mode !== "write" && ["install-agy", "register-agy"].includes(lowerArg)) {
          throw new Error("安装子代理需要 WRITE 模式。");
        }
        if (lowerArg && !["on", "off", "install-agy", "register-agy"].includes(lowerArg)) {
          throw new Error("用法：/subagents [on|off|install-agy]");
        }
        if (lowerArg === "install-agy" || lowerArg === "register-agy") {
          if (!enabled.includes("agy")) throw Error("AGY 已禁用");
          const res = registerMcpInAntigravityGlobalConfig(cwd, engine.getAgyBinary());
          appendTimeline({
            role: "system",
            workflowTag: "subagents",
            isError: !res.ok,
            content: res.message,
          });
          return;
        }

        const next =
          lowerArg === "on"
            ? true
            : lowerArg === "off"
            ? false
            : !enableSubagents;
        engine.setEnableSubagents(next);
        setEnableSubagents(next);
        saveUserPreferences({ enableSubagents: next });
        appendTimeline({
          role: "system",
          workflowTag: "subagents",
          content: `跨模型子代理 MCP 自动挂载已设为: ${
            next
              ? "ON（主控模型可在对话中自主调用 delegate_to_subagent / parallel_subagents 拉起其他模型作为子代理；若需让 Antigravity 端也挂载，可运行 `/subagents install-agy`）"
              : "OFF"
          }`,
        });
        return;
      }

      if (cmd === "/usage") {
        const totals = engine.getUsageTotals();
        const quotas = await engine.getQuotaSummaries();
        const rows = (["claude", "codex", "agy"] as AgentId[]).map((id) => {
          const t = totals[id];
          const name = padDisplay(AGENT_META[id].name, 12);
          if (!t) return `${name}: 本次启动后未运行`;
          const usage = t.usage ? formatUsage(t.usage) : "CLI 未报告用量";
          return `${name}: ${t.turns} 轮 · ${usage}`;
        });
        const all = (["claude", "codex", "agy"] as AgentId[]).reduce<TurnUsage | undefined>(
          (acc, id) => addUsage(acc, totals[id]?.usage),
          undefined
        );
        const text = [
          "本次启动以来的用量（含 /council、/review、/team 内部的每一次调用）：",
          ...rows.map((r) => `  ${r}`),
          ...(all ? [`  ${padDisplay("合计", 12)}: ${formatUsage(all)}`] : []),
          ...(all?.costUsd !== undefined
            ? ["  注：≈$ 是 Claude Code 按官方标价折算的估算值，订阅用户并不按此扣费。"]
            : []),
          ...(quotas.agy ? ["", `AGY 额度：\n  ${quotas.agy.split("\n").join("\n  ")}`] : []),
        ].join("\n");
        appendTimeline({ role: "system", workflowTag: "usage", content: text });
        return;
      }

      if (cmd === "/status") {
        const sessions = engine.getActiveSessions();
        const stats = engine.blackboard.getStats();
        const quotas = await engine.getQuotaSummaries();
        const blocks = engine.getQuotaBlocks();
        const rows = [
          `主控 Agent : ${AGENT_META[leadAgent].name} (${formatModelBadge(
            leadAgent,
            models[leadAgent],
            efforts[leadAgent]
          )})`,
          `权限模式   : ${mode}`,
          `子代理 MCP : ${enableSubagents ? "ON (主控可自主委派异构子代理)" : "OFF"}`,
          `Worktree   : ${useWorktree ? "ON" : "OFF"}`,
          `智能调度   : ${engine.schedulerStatus()}`,
          `共享黑板   : 已记录 ${stats.totalTurns} 轮跨模型对话 (~${stats.approxChars} 字符)`,
          `项目记忆   : ${engine.memory.command("status").text}`,
          engine.agentReport(),
          ...enabled.map(id => AGENT_META[id].name + " 配置：模型=" + (models[id] ?? "default") +
            "，强度=" + (efforts[id] ?? "default") + "，会话=" + (sessions[id] ?? "未激活")),
          ...(quotas.agy ? [`AGY 额度   : ${quotas.agy.split("\n").join("\n               ")}`] : []),
          ...blocks.map(
            (b) => `额度跳过   : ${AGENT_META[b.agent].name}，${formatResetTime(b.until)}（${b.message}）`
          ),
        ];
        const text = ["当前状态：", ...rows.map((r) => `  ${r}`)].join("\n");
        appendTimeline({ role: "system", workflowTag: "status", content: text });
        return;
      }

      if (cmd === "/council") {
        if (!argText) {
          appendTimeline({
            role: "system",
            isError: true,
            content: "用法: `/council <需要多模型并行探讨的问题或架构方案>`",
          });
          return;
        }
        setIsBusy(true);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          await engine.withAgents(selection, () => engine.runCouncil(
            argText,
            {
              onStreamEvent: handleStreamEvent,
              onSystemNote: handleSystemNote,
              onAgentResult: handleAgentResult,
            },
            controller.signal
          ));
        } finally {
          setLiveStatuses(createInitialLiveStatuses());
          setIsBusy(false);
          abortRef.current = null;
        }
        return;
      }

      if (cmd === "/review") {
        setIsBusy(true);
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          await engine.withAgents(selection, () => engine.runCrossReview(
            argText,
            {
              onStreamEvent: handleStreamEvent,
              onSystemNote: handleSystemNote,
              onAgentResult: handleAgentResult,
            },
            controller.signal
          ));
        } finally {
          setLiveStatuses(createInitialLiveStatuses());
          setIsBusy(false);
          abortRef.current = null;
        }
        return;
      }

      if (cmd === "/memory") {
        const result = engine.memory.command(argText);
        appendTimeline({ role: "system", workflowTag: "memory", content: result.text, isError: !result.ok });
        return;
      }
      if (cmd === "/panel") {
        appendTimeline({ role: "system", content: lastTeamSummary.current ?? "本次启动暂无团队运行记录，输入 /team 开始任务。" });
        return;
      }
      if (cmd === "/tasks") {
        appendTimeline({ role: "system", content: engine.listTeamTasks(argText) });
        return;
      }
      if (cmd === "/queue" || cmd === "/team" || cmd === "/resume" || cmd === "/retry") {
        if (cmd === "/team" && !argText) {
          appendTimeline({
            role: "system",
            isError: true,
            content: "用法: `/team <需要多 Agent 拆解协作完成的开发任务>`",
          });
          return;
        }
        setIsBusy(true);
        const controller = new AbortController();
        abortRef.current = controller;
        let snapshot = initialProgress();
        let passed = false;
        setTeam(snapshot);
        try {
          const callbacks = {
            onStreamEvent: (event: StreamEvent) => {
              if (event.type === "thinking" && event.text.trim().startsWith("[xagent]")) {
                handleSystemNote(event.text.trim().slice(8).trim());
              }
            },
            onQueueProgress:setQueueSummary,
            onTeamEvent: (event: TeamEvent) => {
              if (event.type==="start") snapshot=initialProgress();
              snapshot = updateProgress(snapshot, event);
              setTeam(snapshot);
            },
            onSystemNote: handleSystemNote,
            onAgentResult: handleAgentResult,
          };
          if (cmd === "/queue") {
            const result=await queueCommand(cwd,engine,argText,callbacks,controller.signal);
            appendTimeline({role:"system",content:result.content,isError:!result.ok});
            passed=result.ok;
          } else if (cmd === "/team") {
            passed = await engine.withAgents(selection, () => engine.runTeamWorkflow(argText, callbacks, controller.signal, undefined, draft));
          } else {
            passed = await engine.resumeTeamWorkflow(cmd === "/retry" ? "retry" : "resume", argText, callbacks, controller.signal);
          }
        } finally {
          if (snapshot.id && cmd!=="/queue") {
            const status = passed ? "已完成" : controller.signal.aborted || engine.budget?.lastBlocked ? "已暂停" : "未通过";
            lastTeamSummary.current = teamSummary(snapshot, status) +
              (!passed ? "\n恢复任务 /resume " + snapshot.id : "");
            appendTimeline({ role: "system", workflowTag: "team", content: lastTeamSummary.current, isError: status === "未通过" });
          }
          setQueueSummary("");
          setTeam(undefined);
          setMode(engine.getMode());
          setStopping(false);
          setLiveStatuses(createInitialLiveStatuses());
          setIsBusy(false);
          abortRef.current = null;
        }
        return;
      }

      appendTimeline({
        role: "system",
        isError: true,
        content: `未知命令 "${cmd}"。输入 \`/help\` 查看所有支持的命令。`,
      });
    },
    [
      appendTimeline,
      enabled,
      applyAgents,
      cwd,
      access,
      efforts,
      enableSubagents,
      saveUserPreferences,
      engine,
      handleAgentResult,
      handleExit,
      handleStreamEvent,
      handleSystemNote,
      leadAgent,
      mode,
      models,
      useWorktree,
    ]
  );

  const checkpoint = useCallback(() => {
    try { engine.sessions?.save(); }
    catch (error) { reportError(Error("本地会话未保存。" + String(error))); }
  }, [engine,reportError]);

  const handleSubmit = useCallback(
    (input: string) => {
      appendTimeline({ role: "user", content: input });

      if (/^\/[^\s/]+(?:\s|$)/.test(input)) {
        void runSlashCommand(input).catch(reportError).finally(() => {
          if (/^\/(team|auto|council|review|queue|fix|plan|resume|retry)\b/i.test(input)) checkpoint();
          setStopping(false);
        });
        return;
      }

      const remember = /^记住[：:]\s*(.+)$/s.exec(input.trim());
      if (remember) {
        void runSlashCommand("/memory add note " + remember[1]).catch(reportError);
        return;
      }
      const route = parsePromptRouting(input, leadAgent);
      if (!route.prompt) {
        appendTimeline({ role: "system", content: "请在 @ 标签后输入问题。" });
        return;
      }
      setIsBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;

      const taskPromise =
        route.kind === "council"
          ? engine.runCouncil(
              route.prompt,
              {
                onStreamEvent: handleStreamEvent,
                onSystemNote: handleSystemNote,
                onAgentResult: handleAgentResult,
              },
              controller.signal
            )
          : engine.runSingleTurn(
              route.agent,
              route.prompt,
              {
                onStreamEvent: handleStreamEvent,
                onSystemNote: handleSystemNote,
                onAgentResult: handleAgentResult,
              },
              controller.signal,
              { modelOverride: route.modelOverride }
            );

      void taskPromise.catch(reportError).finally(() => {
        checkpoint();
        setMode(engine.getMode());
        setStopping(false);
        setLiveStatuses(createInitialLiveStatuses());
        setIsBusy(false);
        abortRef.current = null;
      });
    },
    [
      appendTimeline,
      engine,
      handleAgentResult,
      handleStreamEvent,
      handleSystemNote,
      leadAgent,
      reportError,
      runSlashCommand, checkpoint,
    ]
  );

  const handleApplyModelPicker = useCallback(
    (params: {
      agent: AgentId;
      model: string | undefined;
      effort: EffortLevel | undefined;
      switchLead: boolean;
    }) => {
      const modelChanged = params.model !== engine.getAllModels()[params.agent];
      const effortChanged = params.effort !== engine.getAllEfforts()[params.agent];
      if (modelChanged) engine.setAgentModel(params.agent, params.model);
      if (effortChanged) engine.setAgentEffort(params.agent, params.effort);
      setModels(engine.getAllModels());
      setEfforts(engine.getAllEfforts());

      if (params.switchLead) {
        engine.setLeadAgent(params.agent);
        setLeadAgent(params.agent);
      }

      if (modelChanged || effortChanged || params.switchLead) saveUserPreferences({
        defaultAgent: params.switchLead ? params.agent : undefined,
        models: modelChanged ? { [params.agent]: params.model } : undefined,
        efforts: effortChanged ? { [params.agent]: params.effort } : undefined,
      });

      setShowModelPicker(false);
      appendTimeline({
        role: "system",
        workflowTag: "model",
        content: `已更新 ${AGENT_META[params.agent].name} 配置为 [${formatModelBadge(
          params.agent,
          params.model,
          params.effort
        )}]${params.switchLead ? " 并设为主控 Agent" : ""}。`,
      });
    },
    [appendTimeline, engine, saveUserPreferences]
  );

  useInput((input,key) => {
    if (!pending) return;
    if (key.escape || (key.ctrl && input === "c")) setPending(undefined);
    else if (input.toLowerCase() === "e") { setSeed({ text: pending.startsWith("/plan run ") ? "/plan edit " + pending.split(" ")[2] + " " : pending }); setPending(undefined); }
    else if (key.return) {
      setPending(undefined);
      void runSlashCommand(pending).catch(reportError).finally(() => { checkpoint(); setStopping(false); });
    }
  }, { isActive: !!pending });

  return (
    <Box flexDirection="column" paddingX={1}>
      <TimelineView items={timeline} liveStatuses={liveStatuses} />
      {team ? <TeamPanel progress={team} stopping={stopping} /> : <HeaderBar
        cwd={cwd}
        gitBranch={gitBranch}
        leadAgent={leadAgent}
        mode={mode}
        useWorktree={useWorktree}
        enableSubagents={enableSubagents}
        enabled={enabled}
        paused={engine.getPausedAgents()}
        health={health}
        models={models}
        efforts={efforts}
      />}
      {showAgents && <AgentPicker enabled={enabled} lead={leadAgent} report={engine.agentReport()}
        onSave={ids => { try { applyAgents(ids); } catch (e) { setShowAgents(false); reportError(e); } }}
        onClose={() => setShowAgents(false)} />}
      {showModelPicker && (
        <ModelPicker
          enabled={enabled}
          allows={(id, model) => engine.allowsModel(id, model)}
          refresh={() => engine.refreshModels()}
          initialAgent={leadAgent}
          currentModels={models}
          currentEfforts={efforts}
          onApply={params => { try { handleApplyModelPicker(params); } catch (e) { setShowModelPicker(false); reportError(e); } }}
          onClose={() => setShowModelPicker(false)}
        />
      )}
      {team && queueSummary && <Text color="cyan" wrap="truncate">{queueSummary}</Text>}
      {isBusy && meter && <Text dimColor>{meter}</Text>}
      {pending && <Text color="cyan">Enter 执行 · E 编辑 · Esc {pending.startsWith("/plan ") ? "保留草案" : "取消"}</Text>}
      <PromptInput
        seed={seed}
        enabled={enabled}
        hidden={showModelPicker || showAgents || !!pending}
        leadAgent={leadAgent}
        mode={mode}
        isBusy={isBusy}
        teamActive={!!team}
        onSubmit={handleSubmit}
        onToggleMode={handleToggleMode}
        onCancelBusy={handleCancelBusy}
        onExit={handleExit}
      />
    </Box>
  );
};
