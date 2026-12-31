import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../project-state.js";
import type { RunTurnResult } from "../types.js";

const row = z.object({
  time: z.number(), project: z.string(), agent: z.enum(["claude","codex","agy"]),
  duration: z.number().nonnegative(), tokens: z.number().nonnegative().nullable(), ok: z.boolean(),
});
const root = () => process.env.XAGENT_USAGE_DIR ||
  join(process.env.XAGENT_TASKS_DIR || join(homedir(), ".xagent"), "usage");
const project = (cwd: string) => basename(stateDirectory(cwd, "tasks"));

export function saveUsage(cwd: string, r: RunTurnResult) {
  if (process.env.VITEST && !process.env.XAGENT_USAGE_DIR) return;
  const time = Date.now();
  const data = { time, project: project(cwd), agent: r.agent, duration: r.durationMs,
    tokens: r.usage && !r.usage.tokensUnknown ? r.usage.inputTokens + r.usage.outputTokens : null, ok: r.ok };
  mkdirSync(root(), { recursive: true, mode: 0o700 });
  appendFileSync(join(root(), new Date(time).toISOString().slice(0,10) + ".jsonl"),
    JSON.stringify(data) + "\n", { mode: 0o600 });
}

export function usageHistory(cwd: string, range: string) {
  const start = new Date();
  start.setHours(0,0,0,0);
  if (range === "week") start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  else if (range === "month") start.setDate(1);
  else if (range === "project") start.setTime(0);
  else if (range !== "today") throw Error("用法：usage today|week|month|project");
  const key = project(cwd);
  const totals = new Map<string, { count: number; missing: number; tokens: number; ms: number; failed: number }>();
  let invalid = 0;
  let files: string[];
  try { files = readdirSync(root()); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    files = [];
  }
  for (const file of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) || file.slice(0,10) < start.toISOString().slice(0,10)) continue;
    for (const line of readFileSync(join(root(), file), "utf8").split("\n")) {
      if (!line) continue;
      try {
        const item = row.parse(JSON.parse(line));
        if (item.time < +start || (range === "project" && item.project !== key)) continue;
        for (const name of [item.agent, "合计"]) {
          const t = totals.get(name) ?? { count: 0, missing: 0, tokens: 0, ms: 0, failed: 0 };
          t.count++; t.ms += item.duration; if (!item.ok) t.failed++;
          if (item.tokens === null) t.missing++; else t.tokens += item.tokens;
          totals.set(name, t);
        }
      } catch { invalid++; }
    }
  }
  return ["用量 · " + range + (range === "project" ? "（当前目录累计）" : "（所有项目）"),
    ...["claude","codex","agy","合计"].flatMap(name => {
      const t = totals.get(name);
      return t ? [name + " · " + t.count + " 次 · " + (t.count === t.missing ? "用量未知" : t.tokens + " tokens") +
        " · 未上报 " + t.missing + " 次 · 失败 " + t.failed + " 次 · 平均 " + (t.ms / t.count / 1000).toFixed(1) + " 秒"] : [];
    }), !totals.size && "暂无记录", invalid && "已跳过异常记录 " + invalid + " 条"].filter(Boolean).join("\n");
}
