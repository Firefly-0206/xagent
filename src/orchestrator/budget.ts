import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { AgentId, RunTurnOptions, RunTurnResult } from "../types.js";

export const budgetSchema = z.object({
  strategy: z.enum(["eco", "balanced", "quality"]).optional(),
  calls: z.number().int().min(0).max(10000).optional(),
  tokens: z.number().int().min(0).max(1_000_000_000).optional(),
  parallel: z.number().int().min(1).max(16).optional(),
  fixes: z.number().int().min(0).max(3).optional(),
}).strict();
type Settings = z.infer<typeof budgetSchema>;
type Meter = { blocked?: boolean; calls: number; tokens: number; missing: number; active: number; queue: Array<() => void> };

interface QueueMeter {
  entryId:string;
  paused():boolean;
  limited: boolean;
  canStart(reserve: number): boolean;
  begin(agent: AgentId): void;
  finish(result?: RunTurnResult): void;
}

export class TaskBudget {
  private readonly scope = new AsyncLocalStorage<Meter>();
  readonly batch = new AsyncLocalStorage<QueueMeter>();
  readonly verification = new AsyncLocalStorage<boolean>();
  private last?: Meter;
  private settings: Settings;
  constructor(config: Settings = {}, private readonly rounds = 1) { this.settings = { ...config }; }
  get strategy() { return this.settings.strategy ?? "balanced"; }
  get fixes() { return this.settings.fixes ?? (this.strategy === "eco" ? 0 : this.rounds); }
  get parallel() { return this.settings.parallel ?? (this.strategy === "eco" ? 1 : 5); }
  get callLimit() { return this.settings.calls; }
  get limited() { return !!(this.batch.getStore()?.limited || this.settings.calls || this.settings.tokens); }
  get lastBlocked() { return this.last?.blocked === true; }
  get blocked() { return this.scope.getStore()?.blocked === true; }
  get active() { return !!this.scope.getStore(); }
  run<T>(fn: () => T) {
    const meter: Meter = { calls: 0, tokens: 0, missing: 0, active: 0, queue: [] };
    this.last = meter;
    return this.scope.run(meter, fn);
  }
  label() {
    const m = this.last;
    return [this.strategy, (m?.calls ?? 0) + "/" + (this.settings.calls || "∞") + " 次",
      (m?.tokens ?? 0) + "/" + (this.settings.tokens || "∞") + " tokens",
      m?.missing ? m.missing + " 次用量未知" : ""].filter(Boolean).join(" · ");
  }
  command(input = "") {
    const args = input.trim().split(/\s+/);
    const [action, value] = args;
    if (action && action !== "status") {
      if (action === "reset" && args.length === 1) this.settings = {};
      else if (args.length === 1 && ["eco","balanced","quality"].includes(action))
        this.settings = budgetSchema.parse({ ...this.settings, strategy: action });
      else {
        const result = budgetSchema.safeParse({ ...this.settings, [action]: Number(value) });
        if (!result.success || args.length !== 2 || !/^\d+$/.test(value)) throw Error("用法：/budget eco|balanced|quality|reset 或 /budget calls|tokens|parallel|fixes 数字");
        this.settings = result.data;
      }
    } else if (value) throw Error("用法：/budget status");
    return this.label() + "\n并发 " + this.parallel + " · 自动修复 " + this.fixes +
      " 轮 · 每次任务重新计数，Token 达限后停止新调用。配置变更仅本次会话生效。";
  }
  canStart(reserve = 0) {
    const meter = this.scope.getStore();
    if (this.batch.getStore()?.canStart(reserve) === false) return false;
    return !meter || ((!this.settings.calls || meter.calls + reserve < this.settings.calls) &&
      (!this.settings.tokens || meter.tokens < this.settings.tokens));
  }
  async dispatch(id: AgentId, opts: RunTurnOptions, fn: () => Promise<RunTurnResult>, preflight?: (queued: boolean) => string | undefined): Promise<RunTurnResult> {
    const meter = this.scope.getStore();
    if (!meter) return fn();
    const queued = meter.active >= this.parallel;
    if (queued) await new Promise<void>(resolve => meter.queue.push(resolve));
    else meter.active++;
    try {
      const batch = this.batch.getStore();
      batch?.paused();
      if (opts.signal?.aborted || !this.canStart(batch && !this.verification.getStore() ? 1 : 0)) {
        if (!opts.signal?.aborted) meter.blocked = true;
        const message = opts.signal?.aborted ? "已取消执行" : batch ? "队列或任务预算不足（预留一次验收）。" : "本次任务预算已达上限，未启动 " + id + "。可调整 /budget 后继续。";
        opts.onEvent?.({ type: "error", agent: id, message });
        return { agent: id, ok: false, notDispatched: true, error: message, text: "", thinking: "", toolCalls: [], durationMs: 0 };
      }
      const unavailable = preflight?.(queued);
      if (unavailable) return { agent:id, ok:false, notDispatched:true, error:unavailable,
        text:"", thinking:"", toolCalls:[], durationMs:0 };
      batch?.begin(id);
      meter.calls++;
      let result: RunTurnResult | undefined;
      try { result = await fn(); return result; }
      finally {
        if (result?.usage && !result.usage.tokensUnknown) meter.tokens += result.usage.inputTokens + result.usage.outputTokens;
        else meter.missing++;
        batch?.finish(result);
      }
    } finally {
      const next = meter.queue.shift();
      if (next) next();
      else meter.active--;
    }
  }
}
