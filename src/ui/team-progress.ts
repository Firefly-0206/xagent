import { stripVTControlCharacters } from "node:util";
import type { TeamEvent } from "../orchestrator/team-events.js";
import { addUsage, formatTokens } from "../providers/usage.js";
import type { AgentId, TurnUsage } from "../types.js";

type Step = Extract<TeamEvent, { type: "step" }>["state"];
interface Row {
  id: string;
  title: string;
  dependsOn?: string[];
  agent: AgentId;
  state: Step | "等待";
  activity?: string;
  since?: number;
  elapsed: number;
  usage?: TurnUsage;
  previous?: AgentId;
}

export interface TeamProgress {
  id: string;
  started: number;
  resumed: boolean;
  isolated: boolean;
  phase: "准备" | "开发" | Extract<TeamEvent, { type: "phase" }>["phase"];
  round: number;
  agent?: AgentId;
  activity?: string;
  rows: Row[];
  integration: string;
  review: string;
  usage?: TurnUsage;
  missing: number;
  overlaps?: number;
}

export function initialProgress(now = Date.now()): TeamProgress {
  return {
    id: "", started: now, resumed: false, isolated: true, phase: "准备", round: 0,
    rows: [], integration: "等待", review: "等待", missing: 0,
  };
}

const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();

export function updateProgress(p: TeamProgress, event: TeamEvent, now = Date.now()): TeamProgress {
  const update = (id: string | undefined, fn: (r: Row) => Row) => p.rows.map(r => r.id === id ? fn(r) : r);
  switch (event.type) {
    case "start":
      return { ...p, id: event.id, resumed: event.resumed, round: event.round, isolated: event.isolated,
        integration: event.isolated ? "等待" : "跳过" };
    case "plan":
      return { ...p, phase: "开发", agent: undefined, activity: undefined,
        rows: event.tasks.map(t => ({ id: t.id, title: clean(t.title), dependsOn: t.dependsOn?.map(clean), agent: t.assignee, state: "等待", elapsed: 0 })) };
    case "phase": {
      const next = { ...p, phase: event.phase, agent: event.agent, round: event.round ?? p.round, activity: undefined };
      if (event.phase === "集成") next.integration = "试合并";
      if (event.phase === "验收") next.review = next.round ? "复验中" : "进行中";
      if (event.phase === "修复" && next.isolated) next.integration = "待重查";
      return next;
    }
    case "step":
      return { ...p, rows: update(event.id, row => {
        const running = event.state === "开发" || event.state === "修复";
        return {
          ...row, agent: event.agent, state: event.state, activity: undefined,
          previous: row.agent === event.agent ? row.previous : row.agent,
          elapsed: row.elapsed + (row.since === undefined ? 0 : Math.max(0, now - row.since)),
          since: running ? now : undefined,
        };
      }) };
    case "activity":
      return event.id
        ? { ...p, rows: update(event.id, r => ({ ...r, activity: clean(event.label) })) }
        : { ...p, activity: clean(event.label) };
    case "usage":
      return { ...p, usage: addUsage(p.usage, event.usage), missing: p.missing + (event.usage && !event.usage.tokensUnknown ? 0 : 1),
        rows: update(event.id, r => ({ ...r, usage: addUsage(r.usage, event.usage) })) };
    case "overlap": return { ...p, overlaps: event.count };
    case "check":
      return { ...p, integration: event.command.replace(/^npm run /, "").split(" --")[0] };
    case "integration":
      return { ...p, integration: event.state };
    case "verdict":
      return { ...p, review: event.blocked && !event.issues ? "未通过" : event.issues === undefined ? "无有效结论" : event.issues ? `待修 ${event.issues} 项` : "通过" };
  }
}

export function clock(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return (secs >= 3600 ? pad(Math.floor(secs / 3600)) + ":" : "") + pad(Math.floor(secs / 60) % 60) + ":" + pad(secs % 60);
}

export const completed = (p: TeamProgress) => p.rows.filter(r => r.state === "完成" || r.state === "复用").length;
export const tokens = (usage?: TurnUsage) => usage && !usage.tokensUnknown ? formatTokens(usage.inputTokens + usage.outputTokens) : "—";

export function teamSummary(p: TeamProgress, outcome: string, now = Date.now()): string {
  const lines = [
    [`${p.id} · ${outcome}`, clock(now - p.started), `本次 ${tokens(p.usage)} tokens${p.missing ? "（仅已上报）" : ""}`].join("  ·  "),
    ...(p.overlaps ? ["预计修改范围重叠 " + p.overlaps + " 处"] : []),
    ...p.rows.map(r => {
      const owner = r.previous ? r.previous + " → " + r.agent : r.agent;
      return `  [${owner}] ${r.title}${r.dependsOn?.length ? " ← " + r.dependsOn.join(", ") : ""} · ${r.state} · ${clock(r.elapsed)} · ${tokens(r.usage)} tokens`;
    }),
  ];
  if (p.rows.length) lines.push(`子任务 ${completed(p)}/${p.rows.length} · 集成 ${p.integration} · 验收 ${p.review} · 修复 ${p.round} 轮`);
  return lines.join("\n");
}
