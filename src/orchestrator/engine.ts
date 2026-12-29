import { TaskBudget } from "./budget.js";
import { chooseEffort, discoverDefault, previewTeam } from "./adaptive.js";
import { saveUsage, usageHistory } from "./usage-history.js";
import { turnAgents } from "../agents.js";
import { refreshModels } from "../model-discovery.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { AGENTS, accountFailure, claudeModel, roster, selectAgents, type Selection } from "../agents.js";
import { orderedTasks, overlaps, extractTeamPlanJson, normalizeTeamPlan, renderTeamPlan, teamPlanJsonSchema } from "./team-plan.js";
export * from "./team-plan.js";
import { describeStats, TeamStore, type TeamState } from "./team-state.js";
import { observeTeamTurn, type TeamEvent } from "./team-events.js";
import { rankAgents, classifyTask, handoffReason, summarizeAttempts, TeamScheduler, type Candidate } from "./scheduler.js";
import { ProjectMemory } from "./project-memory.js";
import { checkIntegration } from "./team-checks.js";
import type { XAgentConfig } from "../config.js";
import type { ProjectAccess } from "../project-access.js";
import { WorkspaceHistory } from "./workspace-history.js";
import { resolveModelInput } from "../models.js";
import {
  AGENT_META,
  type AgentId,
  type EffortLevel,
  type PermissionMode,
  type ProviderAdapter,
  type ProviderHealth,
  type RunTurnOptions,
  type RunTurnResult,
  type StreamEvent,
  type TeamSubtask,
  type TurnUsage,
} from "../types.js";
import { parseJsonLoose } from "../providers/structured.js";
import { formatResetTime, isQuotaError, parseQuotaReset } from "../providers/quota.js";
import { firstLine } from "../providers/tool-summary.js";
import { addUsage } from "../providers/usage.js";
import {
  mergeReviewFindings,
  parseReviewReport,
  renderMergedReview,
  renderReviewReport,
  REVIEW_JSON_SCHEMA,
  type ReviewReport,
} from "./review.js";
import { headAndTail, SharedBlackboard } from "./blackboard.js";
import {
  buildTeamFixPrompt,
  extractTeamVerdict,
  issuesToFix,
  renderTeamVerdict,
  teamVerifyInstructions,
  teamVerifyJsonSchema,
  type TeamIssue,
  type TeamVerdict,
} from "./team-verify.js";
import {
  detectGitBranch, runGit,
  WorktreeManager,
  type FinalizedLease,
  type WorktreeLease,
} from "./worktree.js";

// A rejected turn must not trigger worktree cleanup while sibling agents are still writing.
async function waitForTeamTasks<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

export type PromptRoute =
  | { kind: "single"; agent: AgentId; modelOverride?: string; prompt: string }
  | { kind: "council"; prompt: string };

export function parsePromptRouting(input: string, defaultAgent: AgentId): PromptRoute {
  const trimmed = input.trim();
  const match = /^@(claude|codex|agy|antigravity|all)(?::([^\s,，]+))?(?=$|[\s,，])[,，]?\s*([\s\S]*)$/i.exec(
    trimmed
  );
  if (!match) {
    return { kind: "single", agent: defaultAgent, prompt: trimmed };
  }

  const tag = match[1].toLowerCase();
  const rawModelTag = match[2]?.trim();
  const rest = match[3].trim();
  const prompt = rest;

  if (tag === "all") {
    return { kind: "council", prompt };
  }

  const agent: AgentId =
    tag === "antigravity" || tag === "agy" ? "agy" : (tag as AgentId);

  const modelOverride = rawModelTag
    ? resolveModelInput(rawModelTag, agent).modelId
    : undefined;

  return { kind: "single", agent, modelOverride, prompt };
}

/**
 * Why a WRITE turn may not have done its job, or undefined if nothing points to that.
 * A turn can be `ok` (the agent answered) while its commands or edits were refused.
 */
export function describeTurnProblem(res: RunTurnResult): string | undefined {
  if (!res.ok) {
    return `执行失败：${firstLine(res.error ?? "", 160) || "未知错误"}`;
  }
  const denials = res.permissionDenials ?? [];
  if (denials.length === 0) return undefined;
  const shown = denials
    .slice(0, 3)
    .map((d) => {
      const detail = firstLine(d.detail, 80);
      return detail && detail !== d.toolName ? `${d.toolName}(${detail})` : d.toolName;
    })
    .join("；");
  return `${denials.length} 个操作被权限拦截：${shown}${denials.length > 3 ? " 等" : ""}`;
}

interface TeamProblem {
  sub: TeamSubtask;
  problem: string;
}

function teamSubtaskSection(sub: TeamSubtask, res: RunTurnResult, problem?: string): string[] {
  return [
    `### 子任务 ${sub.id}: ${sub.title} (${AGENT_META[sub.assignee].name})`,
    ...(problem ? [`⚠ 未完成：${problem}`] : []),
    `执行结果:\n${headAndTail(res.text, 2000)}`,
  ];
}

/** For a re-check: what the previous round asked to fix, so the verifier checks each one. */
function recheckLines(previous: TeamIssue[]): string[] {
  if (previous.length === 0) return [];
  return [
    "\n这是修复后的复验。上一轮验收要求修复以下问题，请逐条核实是否已经修好，并检查修复有没有引入新问题；已修好的不要再列出，同一问题的剩余部分不要提高严重程度：",
    ...previous.map((i, idx) => `${idx + 1}. [${i.subtask}] ${i.file ? `${i.file} — ` : ""}${i.title}`),
  ];
}

function groupIssuesBySubtask(subtasks: TeamSubtask[], issues: TeamIssue[]): Array<[TeamSubtask, TeamIssue[]]> {
  return subtasks
    .map((sub) => [sub, issues.filter((i) => i.subtask === sub.id)] as [TeamSubtask, TeamIssue[]])
    .filter(([, list]) => list.length > 0);
}

function problemLinesForVerifier(problems: TeamProblem[]): string[] {
  if (problems.length === 0) return [];
  return [
    "\n⚠ 以下子任务的执行失败或有操作被权限拦截，其要求很可能没有落地，请逐一核实并在结论中明确指出：",
    ...problems.map((p) => `- [${p.sub.id}] ${p.sub.title}：${p.problem}`),
  ];
}

/**
 * For runs that answer in a JSON schema: pass progress (tools, thinking, errors) through but not
 * the answer text, which is raw JSON. The caller shows a rendered version via onAgentResult.
 */
function withoutAnswerText(
  onEvent?: (event: StreamEvent) => void
): ((event: StreamEvent) => void) | undefined {
  return onEvent && ((event) => {
    if (event.type !== "text") onEvent(event);
  });
}

export interface OrchestratorCallbacks {
  onTeamEvent?: (event: TeamEvent) => void;
  onStreamEvent?: (event: StreamEvent) => void;
  onSystemNote?: (note: string, workflowTag?: string) => void;
  onAgentResult?: (result: RunTurnResult, workflowTag?: string) => void;
}

interface TeamRun {
  state: TeamState;
  store: TeamStore;
  scheduler?: TeamScheduler;
}

function readBlocked(result: RunTurnResult, allowWeb = true): boolean {
  const previous = result.priorPermissionDenials?.length ?? 0;
  return !!result.permissionDenials?.some(({ toolName }, index) =>
    !(allowWeb && /^(WebSearch|WebFetch)$/i.test(toolName)) &&
    (index >= previous || !/^(Bash|PowerShell|run_command|command)$/i.test(toolName)));
}

export class OrchestratorEngine {
  private readonly access?: ProjectAccess;
  private readonly providers: Record<AgentId, ProviderAdapter>;
  public readonly blackboard: SharedBlackboard;
  public readonly memory: ProjectMemory;
  private readonly worktrees: WorktreeManager;
  private readonly cwd: string;
  private leadAgent: AgentId;
  private readonly config: XAgentConfig;
  private readonly scope = new AsyncLocalStorage<AgentId[]>();
  private enabled: AgentId[];
  private readonly paused = new Map<AgentId, string>();

  getAgyBinary() { return this.config.binaries.agy; }
  refreshModels() { return refreshModels(this.config, this.participants()); }
  getPausedAgents() { return Object.fromEntries(this.paused); }
  getEnabledAgents() { return [...this.enabled]; }
  allowsModel(id: AgentId, model?: string) {
    return !(id === "agy" && this.config.disableAgyClaude && claudeModel(model));
  }
  private participants() {
    return (this.scope.getStore() ?? this.enabled).filter(id => this.enabled.includes(id) && !this.paused.has(id));
  }
  withAgents<T>(selection: Selection, run: () => T): T {
    const ids = selectAgents(this.enabled, this.config, selection);
    if (!selection.agents && !selection.preset) return run();
    return this.scope.run(ids, run);
  }
  setEnabledAgents(ids: AgentId[]) {
    if (ids.some(id => this.config.projectAgents && !this.config.projectAgents.includes(id))) throw Error("当前项目的 enabledAgents 未允许该助手。");
    const previous = this.enabled;
    this.enabled = [...roster(ids)];
    for (const id of previous) if (!ids.includes(id)) void this.providers[id].resetSession().catch(() => undefined);
    if (!ids.includes(this.leadAgent)) this.leadAgent = ids[0];
    this.healthCache = undefined;
  }
  resumeAgent(id: AgentId) {
    if (!this.enabled.includes(id)) throw Error("请先启用 " + id);
    this.paused.delete(id);
    this.healthCache = undefined;
  }
  agentReport() {
    return AGENTS.map(id => {
      const status = !this.enabled.includes(id) ? "已禁用" : this.paused.get(id) ??
        (this.getQuotaBlocks().some(b => b.agent === id) ? "额度耗尽" :
        this.healthCache?.[id]?.readyMessage ?? "已启用 · 登录状态未知");
      return id + (id === this.leadAgent ? "（主控）" : "") + " · " + status;
    }).join("\n") + (this.config.disableAgyClaude ? "\nAGY 内置 Claude 已禁用" : "");
  }
  private assertAvailable(id: AgentId, model?: string) {
    if (!this.enabled.includes(id)) throw Error(id + " 已禁用，请先调整 /agents。");
    if (this.paused.has(id)) throw Error(id + " " + this.paused.get(id) + "，恢复账号后执行 /agents resume " + id);
    if (!this.participants().includes(id)) throw Error(id + " 不在本次协作名单内。");
    if (!this.allowsModel(id, model)) throw Error("AGY 内置 Claude 已禁用。");
  }
  private mode: PermissionMode;
  private useWorktree: boolean;
  private enableSubagents: boolean;
  private healthCache?: Record<AgentId, ProviderHealth>;
  /** Agents whose last run failed for lack of quota, skipped by multi-agent commands until `until`. */
  private readonly quotaBlocks = new Map<AgentId, { until: Date; message: string }>();
  /** Turns and tokens per agent since this engine started (every run, workflows included). */
  private readonly usageTotals = new Map<AgentId, { turns: number; usage?: TurnUsage }>();
  /** How many times /team hands verifier findings back to the subtask's agent before stopping. */
  readonly budget: TaskBudget;
  private readonly automatic = { model: new Set<AgentId>(), effort: new Set<AgentId>() };
  private usageWarning = false;
  private get teamFixRounds() { return this.budget.fixes; }
  history(range: string) {
    return usageHistory(this.cwd,range) + (this.usageWarning ? "\n部分用量无法写入本机。" : "");
  }
  setAuto(kind: "model" | "effort", id: AgentId, on = true) {
    this.assertAvailable(id);
    if (on) this.automatic[kind].add(id);
    else this.automatic[kind].delete(id);
  }
  private rank(prompt: string, choices: Candidate[]) {
    const fallback = choices.find(c => c.id === this.leadAgent)?.id ?? choices[0]?.id;
    if (!fallback) throw Error("没有可参与的助手，请检查 /agents 和额度。");
    if (!this.smartScheduling) return fallback;
    let history: ReturnType<TeamStore["recentAttempts"]> = [];
    try { history = new TeamStore(this.cwd).recentAttempts(); } catch { /* no local history */ }
    const ranks = rankAgents({title:prompt,id:"auto",prompt,assignee:fallback},choices,history,new Map(),this.preferences);
    // No planner nomination on a single turn.
    for (const item of ranks) if (item.id === fallback) item.score -= 4;
    return ranks.sort((a,b) => b.score-a.score)[0]?.id ?? fallback;
  }
  async autoAgent(prompt: string, signal?: AbortSignal) {
    const ready = await this.getAvailableAgents();
    const choices = (await Promise.all(ready.map(id => this.teamCandidate(id)))).filter(c => c.remaining !== 0);
    signal?.throwIfAborted();
    return this.rank(prompt,choices);
  }
  previewTeam(prompt: string) {
    const ids = this.participants().filter(id => !this.getQuotaBlocks().some(b => b.agent === id));
    if (!ids.length) throw Error("没有可参与的助手，请检查 /agents 和额度。");
    const roles = this.config.roles;
    return previewTeam(prompt,ids,roles?.planner ?? this.leadAgent,roles?.reviewer === "auto" ? undefined : roles?.reviewer,
      this.useWorktree,this.budget,part => this.rank(part,ids.map(id => ({id,model:this.selectedModel(id)}))));
  }
  private smartScheduling: boolean;
  private readonly preferences: NonNullable<XAgentConfig["teamPreferences"]>;

  constructor(options: {
    access?: ProjectAccess;
    cwd: string;
    config: XAgentConfig;
    providers: Record<AgentId, ProviderAdapter>;
  }) {
    this.cwd = options.cwd;
    this.access = options.access;
    this.memory = new ProjectMemory(options.cwd);
    this.providers = this.wrapProviders(options.providers);
    this.config = options.config;
    this.enabled = [...roster(options.config.enabledAgents ?? AGENTS)];
    this.leadAgent = this.enabled.includes(options.config.defaultAgent) ? options.config.defaultAgent : this.enabled[0];
    this.mode = this.access && !this.access.canWrite ? "readonly" : options.config.defaultMode;
    this.useWorktree = options.config.useWorktreeForTeam;
    this.smartScheduling = options.config.smartScheduling !== false;
    const { planner, reviewer, ...roles } = options.config.roles ?? {};
    this.preferences = { ...options.config.teamPreferences, ...roles };
    this.enableSubagents = options.config.enableSubagents;
    const rounds = Number(options.config.teamFixRounds ?? 1);
    this.budget = new TaskBudget(options.config.budget, Number.isFinite(rounds) ? Math.max(0, Math.min(3, Math.floor(rounds))) : 1);
    for (const id of AGENTS) {
      if (options.config.autoEffort && !options.config.efforts?.[id]) this.automatic.effort.add(id);
      if (options.config.autoModel && !options.config.models?.[id]) this.automatic.model.add(id);
    }
    this.blackboard = new SharedBlackboard(options.config.maxContextHandoffChars);
    this.worktrees = new WorktreeManager(options.cwd);
  }

  /** Without a reset time in the message, look again after this long. */
  public static readonly QUOTA_RETRY_MS = 30 * 60_000;

  private wrapProviders(providers: Record<AgentId, ProviderAdapter>): Record<AgentId, ProviderAdapter> {
    const wrapped = {} as Record<AgentId, ProviderAdapter>;
    for (const id of Object.keys(providers) as AgentId[]) {
      const inner = providers[id];
      const runTurn = (opts: RunTurnOptions) => this.budget.dispatch(id, opts, async (): Promise<RunTurnResult> => {
        if (this.automatic.model.has(id) && !opts.modelOverride) opts = { ...opts, modelOverride: discoverDefault(id) };
        if (this.automatic.effort.has(id) && !opts.effortOverride) opts = { ...opts,
          effortOverride: chooseEffort(id,opts.modelOverride ?? inner.getModel(),opts.prompt,this.budget.strategy) };
        // Keep the original project's memory even when this turn uses a temporary checkout.
        const started = Date.now();
        const prepared = this.memory.prepare(opts,id,inner.getSessionId?.());
        let res: RunTurnResult;
        try { res = await turnAgents.run(this.participants(), () => inner.runTurn(prepared.options)); }
        catch (err) {
          if (!accountFailure(String(err)) && (opts.mode !== "readonly" || !opts.freshSession)) {
            this.recordUsage(id, { agent:id, text:"", thinking:"", ok:false, toolCalls:[], durationMs:Date.now()-started });
            throw err;
          }
          res = { agent: id, text: "", thinking: "", ok: false, toolCalls: [], durationMs: 0,
            error: err instanceof Error ? err.message : String(err) };
        }
        const reason = !res.ok && accountFailure(res.error);
        if (reason) {
          this.paused.set(id, reason);
          await inner.resetSession().catch(() => undefined);
          this.healthCache = undefined;
          if (this.leadAgent === id) this.leadAgent = this.enabled.find(a => !this.paused.has(a)) ?? id;
          res = { ...res, error: reason + "，本次会话暂停 " + id + "。恢复后执行 /agents resume " + id + "。" };
        }
        if (res.ok && (res.text.trim() || res.structured) && !opts.signal?.aborted) prepared.commit(inner.getSessionId?.());
        this.recordQuotaOutcome(id, res);
        this.recordUsage(id, res);
        return res;
      }, queued => {
        if (queued && this.getQuotaBlocks().some(b => b.agent === id)) return id + " 排队期间额度耗尽";
        try {
          this.assertAvailable(id, opts.modelOverride ?? (id === "agy" && this.config.disableAgyClaude ? this.selectedModel(id) : undefined));
        }
        catch (error) { return error instanceof Error ? error.message : String(error); }
        return undefined;
      });
      // Everything else goes straight to the adapter, with `this` bound to it, so state such as
      // setModel() lands on the object that runs the turns.
      wrapped[id] = new Proxy(inner, {
        get(target, prop) {
          if (prop === "runTurn") return runTurn;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return wrapped;
  }

  private recordQuotaOutcome(agent: AgentId, res: RunTurnResult): void {
    if (res.ok) {
      this.quotaBlocks.delete(agent);
    } else if (isQuotaError(res.error)) {
      const until =
        parseQuotaReset(res.error ?? "") ?? new Date(Date.now() + OrchestratorEngine.QUOTA_RETRY_MS);
      this.quotaBlocks.set(agent, { until, message: firstLine(res.error ?? "", 160) });
    }
  }

  private recordUsage(agent: AgentId, res: RunTurnResult): void {
    if (this.config.usageHistory !== false) {
      try { saveUsage(this.cwd,res); } catch { this.usageWarning = true; }
    }
    const prev = this.usageTotals.get(agent) ?? { turns: 0 };
    this.usageTotals.set(agent, { turns: prev.turns + 1, usage: addUsage(prev.usage, res.usage) });
  }

  /** Runs and token usage per agent since start, for /usage. */
  public getUsageTotals(): Partial<Record<AgentId, { turns: number; usage?: TurnUsage }>> {
    return Object.fromEntries(this.usageTotals);
  }

  /** Agents currently skipped for lack of quota. */
  public getQuotaBlocks(): Array<{ agent: AgentId; until: Date; message: string }> {
    const now = Date.now();
    const out: Array<{ agent: AgentId; until: Date; message: string }> = [];
    for (const [agent, block] of this.quotaBlocks) {
      if (block.until.getTime() <= now) {
        this.quotaBlocks.delete(agent);
      } else if (this.participants().includes(agent)) {
        out.push({ agent, ...block });
      }
    }
    return out;
  }

  /** Each provider's own quota report, where its CLI can give one. */
  public async getQuotaSummaries(): Promise<Partial<Record<AgentId, string>>> {
    const entries = await Promise.all(
      this.participants().map(async (id) => {
        const summary = await this.providers[id].getQuotaSummary?.().catch(() => undefined);
        return [id, summary] as const;
      })
    );
    return Object.fromEntries(entries.filter(([, v]) => v)) as Partial<Record<AgentId, string>>;
  }

  public getLeadAgent(): AgentId {
    return this.leadAgent;
  }

  public setLeadAgent(agent: AgentId): void {
    this.assertAvailable(agent);
    this.leadAgent = agent;
  }

  public getMode(): PermissionMode {
    return this.mode;
  }

  public setMode(mode: PermissionMode): void {
    if (mode === "readonly") this.access?.cancelOnce();
    if (mode === "write" && this.access && !this.access.canWrite) {
      throw new Error("项目未授权，请先使用 /trust once 或 /trust allow。");
    }
    this.mode = mode;
  }

  private async writeTurn<T>(run: () => Promise<T>, isolated: boolean, callbacks?: OrchestratorCallbacks): Promise<T> {
    if (!this.access) return run();
    const once = this.access.singleUse;
    const access = this.access;
    const authorized = () => {
      access.consumeWrite();
      return run();
    };
    if (!access.canWrite) throw new Error("未获写入授权。");
    try {
      if (isolated) return await authorized();
      return await new WorkspaceHistory(access).record(authorized,
        text => callbacks?.onSystemNote?.(text, "history"));
    } finally {
      if (once && !access.singleUse) {
        this.mode = "readonly";
        callbacks?.onSystemNote?.("本次授权已用完，已恢复只读。", "permission");
      }
    }
  }

  public getUseWorktree(): boolean {
    return this.useWorktree;
  }

  public setUseWorktree(enabled: boolean): void {
    this.useWorktree = enabled;
  }

  public schedulerStatus(setting = ""): string {
    if (setting === "on" || setting === "off") this.smartScheduling = setting === "on";
    else if (setting) return "用法：/scheduler [on|off]";
    const prefs = Object.entries(this.preferences).map(([key, id]) => key + "=" + id);
    return this.smartScheduling
      ? "ON · 按任务类型、规划建议、近期执行记录、额度和负载分配" + (prefs.length ? " · " + prefs.join(", ") : "")
      : "OFF · 按规划分工执行，不自动换人";
  }

  public schedulerReport(): string {
    try {
      return this.schedulerStatus() + "\n" + summarizeAttempts(new TeamStore(this.cwd).recentAttempts());
    } catch {
      return this.schedulerStatus() + "\n无法读取当前项目的执行记录。";
    }
  }

  private selectedModel(id: AgentId) {
    const auto = this.automatic.model.has(id) ? discoverDefault(id) : undefined;
    return auto ?? this.providers[id].getModel() ?? "default";
  }

  private async teamCandidate(id: AgentId): Promise<Candidate> {
    const provider = this.providers[id];
    const model = this.selectedModel(id);
    if (!provider.getRemainingQuotaPct) return { id, model };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const remaining = await Promise.race([
        provider.getRemainingQuotaPct(),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2500); }),
      ]);
      if (remaining !== undefined && remaining >= 0 && remaining <= 100) return { id, model, remaining };
    } catch { /* A missing quota report is not evidence of exhaustion. */ }
    finally { clearTimeout(timer); }
    return { id, model };
  }

  public getEnableSubagents(): boolean {
    return this.enableSubagents;
  }

  public setEnableSubagents(enabled: boolean): void {
    this.enableSubagents = enabled;
  }

  public async checkAllHealth(force = false): Promise<Record<AgentId, ProviderHealth>> {
    const subset = this.scope.getStore();
    if (!subset && this.healthCache && !force) return this.healthCache;
    const active = this.participants();
    const entries = await Promise.all(AGENTS.map(async id => {
      if (active.includes(id)) {
        try { return [id, await this.providers[id].checkHealth()] as const; }
        catch { return [id, { agent: id, backend: id, available: false, readyMessage: "临时故障" }] as const; }
      }
      return [id, { agent: id, backend: id, available: false,
        readyMessage: this.paused.get(id) ?? (this.enabled.includes(id) ? "未参与" : "已禁用") }] as const;
    }));
    const health = Object.fromEntries(entries) as Record<AgentId, ProviderHealth>;
    if (!subset && active.join() === this.participants().join()) this.healthCache = health;
    return health;
  }

  /**
   * Installed agents that are not out of quota. With callbacks, says which ones were skipped.
   */
  public async getAvailableAgents(callbacks?: OrchestratorCallbacks, workflowTag?: string): Promise<AgentId[]> {
    const health = await this.checkAllHealth();
    for (const [id, reason] of this.paused) callbacks?.onSystemNote?.(id + " " + reason + "，本次跳过。", workflowTag);
    const installed = this.participants().filter((id) => health[id].available);
    const blocked = new Map(this.getQuotaBlocks().map((b) => [b.agent, b]));
    const skipped = installed.filter((id) => blocked.has(id));
    if (skipped.length > 0) {
      callbacks?.onSystemNote?.(
        `以下 Agent 额度已用完，本次跳过：${skipped
          .map((id) => `${AGENT_META[id].name}（${formatResetTime(blocked.get(id)?.until)}）`)
          .join("、")}`,
        workflowTag
      );
    }
    return installed.filter((id) => !blocked.has(id));
  }

  public async resetAllSessions(): Promise<void> {
    this.memory.clearSync();
    this.blackboard.clear();
    await Promise.all(this.enabled.map(id => this.providers[id].resetSession()));
  }

  public getActiveSessions(): Record<AgentId, string | undefined> {
    return {
      claude: this.providers.claude.getSessionId(),
      codex: this.providers.codex.getSessionId(),
      agy: this.providers.agy.getSessionId(),
    };
  }

  public getAllModels(): Record<AgentId, string | undefined> {
    return {
      claude: this.providers.claude.getModel(),
      codex: this.providers.codex.getModel(),
      agy: this.providers.agy.getModel(),
    };
  }

  public setAgentModel(agent: AgentId, model: string | undefined): void {
    this.automatic.model.delete(agent);
    this.assertAvailable(agent, model);
    this.providers[agent].setModel(model);
  }

  public getAllEfforts(): Record<AgentId, EffortLevel | undefined> {
    return {
      claude: this.providers.claude.getEffort(),
      codex: this.providers.codex.getEffort(),
      agy: this.providers.agy.getEffort(),
    };
  }

  public setAgentEffort(agent: AgentId, effort: EffortLevel | undefined): void {
    this.automatic.effort.delete(agent);
    this.assertAvailable(agent);
    this.providers[agent].setEffort(effort);
  }

  /**
   * Single-agent conversation turn with automatic cross-agent context handoff.
   */
  public async runSingleTurn(
    agent: AgentId,
    prompt: string,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal,
    overrides?: { readonly?: boolean; modelOverride?: string; effortOverride?: EffortLevel }
  ): Promise<RunTurnResult> {
    if (!this.budget.active) return this.budget.run(() => this.runSingleTurn(agent,prompt,callbacks,signal,overrides));
    this.assertAvailable(agent, overrides?.modelOverride ?? (agent === "agy" && this.config.disableAgyClaude ? this.providers.agy.getModel() : undefined));
    const limit = Math.min(this.config.contextLimits?.[agent] ?? this.config.maxContextHandoffChars,
      this.config.maxContextHandoffChars);
    const handoff = this.blackboard.buildDeltaHandoff(agent,limit);
    const allowSubagents = !this.budget.limited && !overrides?.readonly && this.enableSubagents && (!this.access || (this.access.trusted && !this.access.singleUse));
    const run = () => this.providers[agent].runTurn({
      prompt,
      systemContext: handoff,
      newSessionContext: this.blackboard.buildFullHandoff(limit),
      cwd: this.cwd,
      mode: overrides?.readonly ? "readonly" : this.mode,
      allowSubagents,
      modelOverride: overrides?.modelOverride,
      effortOverride: overrides?.effortOverride,
      signal,
      onEvent: callbacks?.onStreamEvent,
    });

    const writing = !overrides?.readonly && this.mode === "write";
    const result = writing ? await this.writeTurn(run, false, callbacks) : await run();
    if (result.ok && result.text.trim().length > 0) {
      this.blackboard.recordTurn(agent, prompt, result.text);
    }
    callbacks?.onAgentResult?.(result);
    // Refusals are expected in READONLY (plan mode); in WRITE they mean the work did not happen.
    if (writing && result.ok) {
      const problem = describeTurnProblem(result);
      if (problem) {
        callbacks?.onSystemNote?.(
          `⚠ ${AGENT_META[agent].name} 本轮有${problem}，你要求的操作可能没有完成。`,
          "permission"
        );
      }
    }
    return result;
  }

  /**
   * `/council` or `@all`: Parallel multi-agent brainstorm in safe read-only mode + Lead synthesis.
   */
  public async runCouncil(
    prompt: string,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<RunTurnResult[]> {
    if (!this.budget.active) return this.budget.run(() => this.runCouncil(prompt,callbacks,signal));
    const available = await this.getAvailableAgents(callbacks, "council");
    if (available.length === 0) {
      callbacks?.onSystemNote?.(
        "当前没有就绪的官方 Agent CLI/SDK，请先运行 `/doctor` 查看配置指引。",
        "council"
      );
      return [];
    }

    const names = available.map((a) => AGENT_META[a].name).join(" + ");
    callbacks?.onSystemNote?.(
      `正在启动多模型并行会诊 (${names}) [只读安全模式]...`,
      "council"
    );

    const results = await Promise.all(
      available.map((agent) =>
        this.providers[agent]
          .runTurn({
            prompt,
            cwd: this.cwd,
            mode: "readonly",
            freshSession: true,
            signal,
            onEvent: callbacks?.onStreamEvent,
          })
          .then((res) => {
            callbacks?.onAgentResult?.(res, "council");
            return res;
          })
      )
    );

    const succeeded = results.filter((r) => r.ok && r.text.trim().length > 0);
    if (succeeded.length >= 2 && !signal?.aborted && (this.budget.strategy === "eco" || !this.budget.canStart())) {
      for (const r of succeeded) this.blackboard.recordTurn(r.agent, "[Council] " + prompt, r.text, { inNativeSession:false });
      callbacks?.onSystemNote?.("按预算保留各助手原文，跳过额外汇总调用。", "council");
      return results;
    }
    if (succeeded.length >= 2 && !signal?.aborted) {
      const synthesizer: AgentId = succeeded.some(r => r.agent === this.leadAgent)
        ? this.leadAgent
        : succeeded[0].agent;

      callbacks?.onSystemNote?.(
        `正在由 ${AGENT_META[synthesizer].name} 汇总各方观点生成共识结论...`,
        "council-synthesis"
      );

      const synthesisPrompt = [
        `用户问题：\n${prompt}\n`,
        "以下是多个不同模型 Agent 的独立分析结果：",
        ...succeeded.map(
          (r) => `\n=== ${AGENT_META[r.agent].name} ===\n${headAndTail(r.text, 4000)}`
        ),
        "\n请你作为首席架构师进行客观汇总：",
        "1. **核心共识**：各方一致认同的方案要点；",
        "2. **关键分歧与权衡**：不同模型的独特视角或方案取舍；",
        "3. **最终推荐行动方案**：给出最稳妥、清晰的可执行步骤。",
      ].join("\n");

      const synthesisRes = await this.providers[synthesizer].runTurn({
        prompt: synthesisPrompt,
        cwd: this.cwd,
        mode: "readonly",
        freshSession: true,
        signal,
        onEvent: callbacks?.onStreamEvent,
      });

      if (synthesisRes.ok && synthesisRes.text.trim().length > 0) {
        this.blackboard.recordTurn(
          synthesizer,
          `[Council] ${prompt}`,
          synthesisRes.text,
          { inNativeSession: false }
        );
      } else {
        for (const r of succeeded) this.blackboard.recordTurn(r.agent, "[Council] " + prompt,
          r.text, { inNativeSession: false });
      }
      callbacks?.onAgentResult?.(synthesisRes, "council-synthesis");
      results.push(synthesisRes);
    } else if (succeeded.length === 1) {
      this.blackboard.recordTurn(
        succeeded[0].agent,
        `[Council] ${prompt}`,
        succeeded[0].text,
        { inNativeSession: false }
      );
    }

    return results;
  }

  /**
   * `/review [scope]`: Heterogeneous multi-agent parallel code review.
   */
  public async runCrossReview(
    scopeArg: string,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<RunTurnResult[]> {
    if (!this.budget.active) return this.budget.run(() => this.runCrossReview(scopeArg,callbacks,signal));
    const available = await this.getAvailableAgents(callbacks, "review");
    if (available.length === 0) {
      callbacks?.onSystemNote?.(
        "当前没有就绪的官方 Agent CLI/SDK，请先运行 `/doctor` 查看配置指引。",
        "review"
      );
      return [];
    }

    const scopeDesc = scopeArg.trim()
      ? `目标范围：${scopeArg.trim()}`
      : "目标范围：当前工作区未提交的 Git 变更（若无 Git 变更则审查核心源码文件）";

    const roleAngles: Record<AgentId, string> = {
      claude: "重点关注：架构合理性、边界逻辑 Bug、错误处理完整性与可维护性。",
      codex: "重点关注：并发/异步竞态、安全隐患、输入校验、类型与运行时异常风险。",
      agy: "重点关注：跨模块接口一致性、性能瓶颈、边缘场景覆盖与改进建议。",
    };

    callbacks?.onSystemNote?.(
      `正在启动交叉 Code Review (${available.map((a) => AGENT_META[a].name).join(" + ")})...`,
      "review"
    );

    const reviews = await Promise.all(
      available.map((agent) => {
        const reviewPrompt = [
          "请对当前项目执行严格的只读代码审查（Code Review）。",
          scopeDesc,
          roleAngles[agent],
          "请按 CRITICAL / HIGH / MEDIUM / LOW 分级给出每个问题的文件、行号（不确定时为 null）、标题、原因与修复建议；没有发现问题时 findings 为空数组，并在 summary 中说明。",
          "若无法使用结构化输出，请只输出一个符合上述字段（summary、findings[severity,file,line,title,detail,suggestion]）的 ```json 代码块。",
        ].join("\n");

        return this.providers[agent]
          .runTurn({
            prompt: reviewPrompt,
            cwd: this.cwd,
            mode: "readonly",
            freshSession: true,
            outputSchema: REVIEW_JSON_SCHEMA,
            signal,
            onEvent: withoutAnswerText(callbacks?.onStreamEvent),
          })
          .then((raw) => {
            if (readBlocked(raw)) {
              raw = { ...raw, ok: false, text: "", error: "审查操作被拒绝，无法确认审查范围。" };
            }
            const decoded = raw.ok ? raw.structured ?? parseJsonLoose(raw.text) : undefined;
            const report = parseReviewReport(decoded);
            if (raw.ok && !report && (decoded != null || raw.structured !== undefined || /^\s*\{|```json\b|"(?:summary|findings)"\s*:/i.test(raw.text))) {
              raw = { ...raw, ok: false, error: "审查结果不完整或存在冲突，无法确认结论。" };
            }
            // Show a readable report instead of the raw JSON answer.
            const res: RunTurnResult = {
              ...raw,
              text: report ? renderReviewReport(report) : raw.text,
              notStreamed: true,
            };
            callbacks?.onAgentResult?.(res, "review");
            return { res, report };
          });
      })
    );
    const results: RunTurnResult[] = reviews.map((r) => r.res);

    const succeeded = results.filter((r) => r.ok && r.text.trim().length > 0);
    const missing = results.filter(r => !succeeded.includes(r)).map(r => AGENT_META[r.agent].name);
    const warning = missing.length ? "未完成审查：" + missing.join("、") + "。以下结论仅基于成功返回的报告。\n\n" : "";
    if (warning) callbacks?.onSystemNote?.(warning.trim(), "review");
    const structuredReports = reviews.filter(
      (r): r is { res: RunTurnResult; report: ReviewReport } => r.res.ok && r.report !== undefined
    );

    if (succeeded.length === 1 && !signal?.aborted) {
      const only = succeeded[0];
      this.blackboard.recordTurn(only.agent, "[Review] " + scopeDesc, warning + only.text, { inNativeSession: false });
    }

    // Every reviewer answered in the schema: merge in code, no extra model call.
    if (succeeded.length >= 2 && structuredReports.length === succeeded.length && !signal?.aborted) {
      const reports = structuredReports.map((r) => ({ agent: r.res.agent, report: r.report }));
      const text = warning + renderMergedReview(mergeReviewFindings(reports), reports);
      const owner = succeeded.some(r => r.agent === this.leadAgent) ? this.leadAgent : succeeded[0].agent;
      const merged: RunTurnResult = {
        agent: owner,
        modelUsed: "xagent 代码合并（未调用模型）",
        ok: true,
        notStreamed: true,
        text,
        thinking: "",
        toolCalls: [],
        durationMs: 0,
      };
      this.blackboard.recordTurn(owner, `[Review] ${scopeDesc}`, text, { inNativeSession: false });
      callbacks?.onAgentResult?.(merged, "review-summary");
      results.push(merged);
      return results;
    }

    if (succeeded.length >= 2 && !signal?.aborted && (this.budget.strategy === "eco" || !this.budget.canStart())) {
      for (const r of succeeded) this.blackboard.recordTurn(r.agent, "[Review] " + scopeDesc, r.text, { inNativeSession:false });
      callbacks?.onSystemNote?.("按预算保留各助手原文，跳过额外汇总调用。", "review");
      return results;
    }
    if (succeeded.length >= 2 && !signal?.aborted) {
      const unstructured = succeeded
        .filter((r) => !structuredReports.some((sr) => sr.res === r))
        .map((r) => AGENT_META[r.agent].name);
      callbacks?.onSystemNote?.(
        `${unstructured.join("、")} 没有按要求的结构给出审查结果，改由模型合并（会多调用一次模型）。`,
        "review"
      );
      const synthesizer = succeeded.some(r => r.agent === this.leadAgent)
        ? this.leadAgent
        : succeeded[0].agent;

      callbacks?.onSystemNote?.(
        `正在由 ${AGENT_META[synthesizer].name} 去重合并交叉审查报告...`,
        "review-summary"
      );

      const mergePrompt = [
        `请将以下多模型独立 Code Review 报告去重合并为一份结构清晰的最终审查清单（${scopeDesc}）：`,
        ...succeeded.map(
          (r) => `\n=== Reviewer: ${AGENT_META[r.agent].name} ===\n${headAndTail(r.text, 4000)}`
        ),
        "\n输出要求：按严重程度排序，标注是由哪几个模型共同发现或单独发现的问题，并给出具体修复优先级。",
      ].join("\n");

      const merged = await this.providers[synthesizer].runTurn({
        prompt: mergePrompt,
        cwd: this.cwd,
        mode: "readonly",
        freshSession: true,
        signal,
        onEvent: callbacks?.onStreamEvent,
      });

      if (merged.ok && merged.text.trim().length > 0) {
        if (warning) merged.text = warning + merged.text;
        this.blackboard.recordTurn(
          synthesizer,
          `[Review] ${scopeDesc}`,
          merged.text,
          { inNativeSession: false }
        );
      } else {
        for (const r of succeeded) this.blackboard.recordTurn(r.agent, "[Review] " + scopeDesc,
          warning + r.text, { inNativeSession: false });
      }
      callbacks?.onAgentResult?.(merged, "review-summary");
      results.push(merged);
    }

    return results;
  }

  public listTeamTasks(id = ""): string {
    try { return new TeamStore(this.cwd).describe(id); }
    catch (error) { return "无法读取任务：" + String(error); }
  }

  public resumeTeamWorkflow(
    action: "resume" | "retry", id = "", callbacks?: OrchestratorCallbacks, signal?: AbortSignal
  ): Promise<boolean> {
    return this.runTeamWorkflow("", callbacks, signal, { action, id });
  }

  public async runTeamWorkflow(
    task: string,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal,
    restore?: { action: "resume" | "retry"; id: string }
  ): Promise<boolean> {
    if (!this.budget.active) return this.budget.run(() => this.runTeamWorkflow(task,callbacks,signal,restore));
    if (this.mode === "readonly") {
      // /team writes code in phase 2; never silently escalate past the user's READONLY choice.
      callbacks?.onSystemNote?.(
        "当前为 READONLY，团队任务需要写入。请使用 /trust once，或信任项目后切换到 WRITE。",
        "team"
      );
      return false;
    }

    const once = this.access?.singleUse;
    try {
      if (this.useWorktree && !this.worktrees.canUseWorktrees()) {
        callbacks?.onSystemNote?.("无法隔离，已停止。请从已有提交的 Git 仓库根目录启动并授权，或用 /worktree off 在当前目录执行。", "team");
        return false;
      }
      return await this.writeTurn(() => this.runWritableTeam(task, callbacks, signal, restore), this.useWorktree, callbacks);
    } finally {
      if (once && this.access?.singleUse) {
        this.setMode("readonly");
        callbacks?.onSystemNote?.("本次团队授权已结束，已恢复只读。", "permission");
      }
    }
  }

  private async runWritableTeam(
    task: string,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal,
    restore?: { action: "resume" | "retry"; id: string }
  ): Promise<boolean> {
    try {
      const store = new TeamStore(this.cwd);
      const state = restore ? store.claim(restore.action, restore.id) : store.create(task, this.useWorktree);
      if (!restore && this.scope.getStore()) state.selectedAgents = [...this.scope.getStore()!];
      if (state.isolated !== this.useWorktree) {
        throw new Error("请先恢复原任务的隔离设置 /worktree " + (state.isolated ? "on" : "off"));
      }
      if (!state.isolated) {
        const branch = detectGitBranch(this.cwd);
        if (restore && branch !== state.workspaceBranch) throw new Error("当前分支与原任务不符，请先切回原工作分支。");
        if (branch === "HEAD") {
          const head = runGit(this.cwd, ["rev-parse", "--verify", "HEAD"]);
          if (!head.ok || (restore && head.stdout !== state.detachedHead)) {
            throw new Error("游离 HEAD 与任务原提交不符或原提交未知，已停止恢复。");
          }
          state.detachedHead = head.stdout;
        }
        state.workspaceBranch = branch;
      }
      const ok = await store.run(state, async () => {
        callbacks?.onTeamEvent?.({ type: "start", id: state.id, isolated: state.isolated, resumed: !!restore, round: state.round });
        callbacks?.onSystemNote?.((restore ? "恢复任务 " : "新任务 ") + state.id + " · " + state.phase, "team");
        const stats = state.stats ??= { elapsed: 0, calls: 0, missing: 0, input: 0, output: 0 };
        const started = Date.now();
        const previous = stats.elapsed;
        const tick = () => { stats.elapsed = previous + Math.max(0, Date.now() - started); };
        try {
          const selected = (state.selectedAgents ?? this.enabled).filter(id => this.enabled.includes(id));
          if (!selected.length) throw Error("原任务参与者均已禁用，请先启用至少一位原参与者。");
          return await this.scope.run(selected, () => this.executeTeam(state, store, {
            ...callbacks,
            onTeamEvent(event) {
              if (event.type === "usage") {
                stats.calls++;
                if (event.usage) {
                  stats.input += event.usage.inputTokens;
                  stats.output += event.usage.outputTokens;
                } else stats.missing++;
                tick();
                store.save(state);
              }
              callbacks?.onTeamEvent?.(event);
            },
          }, signal));
        } finally {
          tick();
          callbacks?.onSystemNote?.(describeStats(stats), "team");
        }
      }, signal, () => this.budget.blocked ? "任务达到预算上限，请调整 /budget 后恢复。" : undefined);
      if (!ok && this.budget.blocked) callbacks?.onSystemNote?.("已暂停，请调整 /budget 后恢复。", "team");
      callbacks?.onSystemNote?.(ok ? "任务已完成 " + state.id : "已保存进度，可执行 /resume " + state.id, "team");
      if (state.isolated && state.branches.length) {
        callbacks?.onSystemNote?.(`查看隔离分支：/diff ${state.id}。/undo 不会删除分支。`, "team");
      }
      if (ok && state.issues.length) {
        try {
          const count = this.memory.suggest([...(state.earlierIssues ?? []), ...state.issues]);
          if (count) callbacks?.onSystemNote?.(`新增 ${count} 条待确认经验，请用 /memory 查看。确认前不会分享给 Agent。`, "memory");
        } catch {
          callbacks?.onSystemNote?.("未能保存候选经验，任务结果不受影响。", "memory");
        }
      }
      return ok;
    } catch (error) {
      callbacks?.onSystemNote?.("任务停止：" + (error instanceof Error ? error.message : String(error)), "team");
      return false;
    }
  }

  private async executeTeam(
    state: TeamState, store: TeamStore, callbacks?: OrchestratorCallbacks, signal?: AbortSignal
  ): Promise<boolean> {
    const task = state.task;
    if (state.isolated && this.worktrees.hasLocalChanges()) {
      callbacks?.onSystemNote?.("当前工作区有未提交的修改。隔离任务从 Git 提交开始，不包含这些修改。", "team");
    }
    const notify = (text: string) => callbacks?.onSystemNote?.(text, "team-scheduler");
    if (this.smartScheduling && !this.scope.getStore() && this.healthCache) await this.checkAllHealth(true);
    let available = await this.getAvailableAgents(callbacks, "team");
    const hadAvailable = available.length > 0;
    let scheduler: TeamScheduler | undefined;
    if (this.smartScheduling) {
      const candidates = await Promise.all(available.map(id => this.teamCandidate(id)));
      for (const c of candidates) {
        if (c.remaining !== undefined && c.remaining <= 25) {
          notify(`${c.id} 剩余 ${c.remaining}% ，${c.remaining === 0 ? "本轮跳过" : "降低优先级"}。`);
        }
      }
      const eligible = candidates.filter(c => c.remaining !== 0);
      available = eligible.map(c => c.id);
      scheduler = new TeamScheduler(eligible, store.recentAttempts(), this.preferences, notify);
    }
    if (signal?.aborted) return false;
    const run = { state, store, scheduler };
    if (available.length === 0) {
      state.reason = hadAvailable || this.getQuotaBlocks().length > 0
        ? "可用助手额度均已用完，请稍后恢复任务。"
        : "当前没有就绪的官方 Agent CLI/SDK，请先运行 /doctor 查看配置指引。";
      callbacks?.onSystemNote?.(state.reason, "team");
      return false;
    }

    const preferred = this.config.roles?.planner ?? this.leadAgent;
    const planner = available.includes(preferred) ? preferred : available[0];
    if (!state.plan) {
      // Phase 1: Task Decomposition
      callbacks?.onSystemNote?.(
        `[阶段 1/3] 主架构师 (${AGENT_META[planner].name}) 正在分析代码库并拆解多 Agent 子任务...`,
        "team-plan"
      );

      const plannerPrompt = [
        `我们需要多 Agent 协作完成以下开发任务：\n${task}\n`,
        `当前可用的官方执行 Agent 列表：${available.join(", ")}`,
        "请先快速浏览项目结构（只读），然后将任务拆解为 1 到 5 个边界清晰、互不冲突的子任务，并严格输出一个 ```json 代码块，格式如下：",
        "每项 id 唯一。dependsOn 列出必须先完成的子任务 id，无依赖用 []，禁止循环。共享文件尽量按依赖顺序修改。",
        "```json",
        '{',
        '  "summary": "整体架构方案简述",',
        '  "subtasks": [',
        '    {',
        '      "id": "step-1",',
        '      "title": "子任务简短标题",',
        `      "assignee": "${available[0]}",`,
        '      "prompt": "给该执行 Agent 的详细开发指令与边界约束",',
        '      "dependsOn": [],',
        '      "filesHint": ["涉及的文件路径"]',
        '    }',
        '  ]',
        '}',
        "```",
      ].join("\n");

      callbacks?.onTeamEvent?.({ type: "phase", phase: "规划", agent: planner });
      const planRes = await observeTeamTurn(callbacks?.onTeamEvent, {
        prompt: plannerPrompt,
        outputSchema: teamPlanJsonSchema(available),
        cwd: this.cwd,
        mode: "readonly",
        freshSession: true,
        signal,
        onEvent: withoutAnswerText(callbacks?.onStreamEvent),
      }, opts => this.providers[planner].runTurn(opts));

      if (!planRes.ok || readBlocked(planRes, false) || signal?.aborted) {
        state.reason = describeTurnProblem(planRes);
        callbacks?.onAgentResult?.({ ...planRes, notStreamed: true }, "team-plan");
        return false;
      }

      // Prefer the CLI-validated structured answer; the text parse covers backends without it.
      const plan = normalizeTeamPlan(planRes.structured, available) ?? extractTeamPlanJson(planRes.text, available);
      if (!plan) callbacks?.onSystemNote?.("规划格式无效，将由规划者执行原始任务。", "team-plan");
      const subtasks: TeamSubtask[] = plan ?? [
        {
          id: "step-1",
          title: "执行核心任务实现",
          assignee: planner,
          prompt: task,
        },
      ];
      for (const sub of subtasks) scheduler?.assign(sub, false);
      const planSummary = (planRes.structured as { summary?: unknown } | undefined)?.summary;
      callbacks?.onAgentResult?.(
        {
          ...planRes,
          text: renderTeamPlan(subtasks, typeof planSummary === "string" ? planSummary : undefined),
          notStreamed: true,
        },
        "team-plan"
      );
      state.plan = { subtasks };
      state.planner = planner;
      state.phase = "开发";
      store.save(state);
    } else {
      for (const sub of state.plan.subtasks) {
        if (state.replies["exec:" + sub.id]?.trim()) continue;
        if (scheduler) scheduler.assign(sub, true);
        else if (!available.includes(sub.assignee)) sub.assignee = available[0];
      }
      store.save(state);
    }
    const subtasks = orderedTasks(state.plan.subtasks);
    callbacks?.onTeamEvent?.({ type: "plan", tasks: subtasks.map(({ id, title, assignee, dependsOn }) =>
      ({ id, title, assignee, dependsOn })) });
    const risks = overlaps(subtasks);
    if (risks.length) {
      callbacks?.onTeamEvent?.({ type: "overlap", count: risks.length });
      callbacks?.onSystemNote?.("预计修改范围重叠，请关注合并冲突：" + risks.join("；"), "team");
    }
    if (signal?.aborted) return false;

    // Direct workspace writes only run when the user opted out of isolation.
    if (state.isolated) {
      const leases = this.createAllLeases(subtasks, state, store, callbacks);
      if (!leases) return false;
      const finalized = new Map<string, FinalizedLease>();
      let passed = false;
      try {
        passed = await this.runTeamParallel(task, subtasks, leases, finalized, run, callbacks, signal);
      } finally {
        callbacks?.onTeamEvent?.({ type: "phase", phase: "收尾" });
        this.cleanupLeases(leases, finalized, passed, state, store, callbacks);
      }
      return passed;
    }

    const { summaries: executionSummaries, problems } = await this.runTeamSequential(
      subtasks, run,
      callbacks,
      signal
    );
    if (signal?.aborted) return false;
    if (this.reportTeamProblems(subtasks, problems, callbacks)) return false;

    if (problems.some(p => p.problem === "前置任务未完成")) return false;
    const fixSummaries: string[] = [];
    let fixProblems: TeamProblem[] = [];
    return this.runTeamVerifyLoop(
      state, store, task,
      subtasks,
      scheduler,
      async (previous) => ({
        ready: !problems.length && !fixProblems.length,
        body: [
          "各执行 Agent 已在当前工作区按序执行以下子任务：",
          executionSummaries.join("\n\n"),
          ...(fixSummaries.length > 0 ? ["\n修复轮的执行情况：", fixSummaries.join("\n\n")] : []),
          ...problemLinesForVerifier([...problems, ...fixProblems]),
          ...recheckLines(previous),
          "\n请以只读审查者身份检查当前工作区代码改动：",
          "1. 验证功能是否完整满足需求；",
          "2. 指出任何遗漏或潜在 Bug；",
          "3. 给出简洁的最终交付总结。",
        ],
        addDirs: [],
      }),
      async (toFix) => {
        fixProblems = [];
        // One workspace: fix one subtask at a time so agents never write the same tree at once.
        for (const [sub, issues] of groupIssuesBySubtask(subtasks, toFix)) {
          if (fixProblems.length && subtasks.some(t => t.dependsOn?.length)) return;
          if (signal?.aborted) break;
          const res = await this.runSavedStep(run, sub, "fix", callbacks, {
            prompt: buildTeamFixPrompt(task, sub, issues),
            cwd: this.cwd,
            mode: "write",
            freshSession: true,
            signal,
            onEvent: callbacks?.onStreamEvent,
          });
          const problem = signal?.aborted ? undefined : describeTurnProblem(res);
          if (problem) fixProblems.push({ sub, problem });
          else if (!signal?.aborted) {
            const index = problems.findIndex(p => p.sub.id === sub.id);
            if (index >= 0) problems.splice(index, 1);
          }
          fixSummaries.push(teamSubtaskSection(sub, res, problem).join("\n").replace("### 子任务", "### 修复子任务"));
        }
      },
      callbacks,
      signal
    );
  }

  /** Verify; while it finds issues to fix and rounds remain, hand them back and verify again. */
  private async runTeamVerifyLoop(
    state: TeamState, store: TeamStore,
    task: string,
    subtasks: TeamSubtask[],
    scheduler: TeamScheduler | undefined,
    buildRequest: (previous: TeamIssue[]) => Promise<{ ready: boolean; body: string[]; addDirs: string[] }>,
    fix: (toFix: TeamIssue[]) => Promise<void>,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<boolean> {
    const pendingFix = state.phase === "修复" && state.issues.some(issue =>
      !Object.hasOwn(state.replies, "fix:" + state.round + ":" + issue.subtask));
    if (pendingFix && !this.teamFixRounds) {
      state.reason = "存在未完成的修复，当前修复预算为 0。请调整 /budget fixes 后恢复。";
      callbacks?.onSystemNote?.(state.reason, "team-fix");
      return false;
    }
    const limit = state.round + this.teamFixRounds - Number(pendingFix);
    for (;;) {
      if (state.phase === "修复") {
        callbacks?.onTeamEvent?.({ type: "phase", phase: "修复", round: state.round });
        await fix(state.issues);
        if (signal?.aborted || state.issues.some(issue =>
          !Object.hasOwn(state.replies, "fix:" + state.round + ":" + issue.subtask))) return false;
      }
      state.phase = "验收";
      store.save(state);
      const { ready, body, addDirs } = await buildRequest(state.outstanding?.length ? state.outstanding : state.issues);
      if (signal?.aborted) return false;
      const reviewer = await this.pickTeamReviewer(subtasks, scheduler);
      if (!reviewer) {
        state.reason = "暂无可用验收 Agent，稍后可从验收阶段恢复。";
        callbacks?.onSystemNote?.(state.reason, "team-verify");
        return false;
      }
      callbacks?.onTeamEvent?.({ type: "phase", phase: "验收", agent: reviewer, round: state.round });
      if (!ready) state.reason ??= "执行或集成未通过";
      const verdict = await this.runTeamVerify(task, subtasks, reviewer, body, addDirs, state.round, ready, state, callbacks, signal);
      callbacks?.onTeamEvent?.({ type: "verdict", blocked: !ready, issues: verdict ? issuesToFix(verdict).length : undefined });
      if (!verdict || signal?.aborted) {
        state.reason ??= "验收未返回有效结果";
        return false;
      }
      const toFix = issuesToFix(verdict);
      state.outstanding = toFix;
      if (toFix.length === 0) return ready;
      if (state.round >= limit) {
        state.reason = toFix.map(issue => issue.title).join("；").slice(0, 300);
        callbacks?.onSystemNote?.(
          this.teamFixRounds === 0
            ? `验收指出 ${toFix.length} 个需要修复的问题。自动修复已关闭（teamFixRounds = 0），请在合并前处理。`
            : `已自动修复 ${this.teamFixRounds} 轮，复验仍指出 ${toFix.length} 个需要修复的问题，请在合并前处理。`,
          "team-fix"
        );
        return false;
      }
      const groups = groupIssuesBySubtask(subtasks, toFix);
      if (state.issues.length) state.earlierIssues = [...(state.earlierIssues ?? []), ...state.issues].slice(-30);
      state.issues = toFix;
      state.phase = "修复";
      state.round++;
      store.save(state);
      callbacks?.onSystemNote?.(
        [
          `[修复 ${state.round}/${limit}] 验收指出 ${toFix.length} 个需要修复的问题，交回负责的 Agent 修复后再复验：`,
          ...groups.map(([sub, list]) => `  [${sub.id}] ${AGENT_META[sub.assignee].name}：${list.length} 个`),
        ].join("\n"),
        "team-fix"
      );
    }
  }

  /** A different model family than the main coder, if one is available. */
  private async pickTeamReviewer(subtasks: TeamSubtask[], scheduler?: TeamScheduler): Promise<AgentId | undefined> {
    const available = (await this.getAvailableAgents()).filter(id => !scheduler || scheduler.candidates.some(c => c.id === id));
    const preferred = this.config.roles?.reviewer;
    if (preferred && preferred !== "auto" && available.includes(preferred)) return preferred;
    return available.find(id => !subtasks.some(sub => sub.assignee === id))
      ?? available.find(id => id !== subtasks[0]?.assignee) ?? available[0];
  }

  /** Save each allocation before dispatch so a restart can reuse even a partial set. */
  private createAllLeases(
    subtasks: TeamSubtask[], state: TeamState, store: TeamStore,
    callbacks?: OrchestratorCallbacks
  ): Map<string, WorktreeLease> | undefined {
    if (!this.worktrees.canUseWorktrees()) {
      callbacks?.onSystemNote?.(
        "[阶段 2/3] 无法隔离，已停止。请先创建 Git 提交，或明确使用 /worktree off 在当前目录执行。",
        "team-exec"
      );
      return undefined;
    }

    const leases = new Map<string, WorktreeLease>();
    try {
      for (const sub of subtasks) {
        const saved = state.branches.find(b => b.sub === sub.id);
        const lease = saved
          ? this.worktrees.restoreLease(saved.id, sub.assignee, saved.baseSha, saved.tip)
          : this.worktrees.createLease(sub.id, sub.assignee, state.branches[0]?.baseSha);
        if (!lease) throw new Error("无法创建子任务工作区 " + sub.id);
        leases.set(sub.id, lease);
        if (!saved) {
          state.branches.push({ sub: sub.id, id: lease.id, baseSha: lease.baseSha });
          store.save(state);
        }
        if (saved) {
          lease.inherited = saved.inherited;
          // Older versions saved the answer before Git. Never accept an unproven success.
          if (!saved.finalized && !saved.tip) {
            delete state.replies["exec:" + sub.id];
            delete state.replies["fix:" + state.round + ":" + sub.id];
          }
        }
      }
      return leases;
    } catch (error) {
      for (const lease of leases.values()) {
        if (!lease.reused && !this.worktrees.removeLease(lease))
          callbacks?.onSystemNote?.("未能卸载，已保留 " + lease.path, "team");
      }
      throw error;
    }
  }

  private async runSavedStep(
    run: TeamRun, sub: TeamSubtask, kind: "exec" | "fix",
    callbacks: OrchestratorCallbacks | undefined, options: RunTurnOptions
  ): Promise<RunTurnResult> {
    const { state, store, scheduler } = run;
    const key = kind === "exec" ? "exec:" + sub.id : "fix:" + state.round + ":" + sub.id;
    if (Object.hasOwn(state.replies, key) && state.replies[key].trim()) {
      callbacks?.onTeamEvent?.({ type: "step", id: sub.id, agent: sub.assignee, state: "复用" });
      callbacks?.onSystemNote?.("复用已完成步骤 " + key, "team");
      return { agent: sub.assignee, ok: true, text: state.replies[key], thinking: "", toolCalls: [], durationMs: 0 };
    }
    if (state.started.includes(key)) {
      options.prompt += "\n这是一次断点恢复，请先检查工作区和 Git 中已完成的部分，保留已有改动，仅补齐尚未完成的工作。";
    } else {
      state.started.push(key);
      store.save(state);
    }
    const blocked = () => new Set([...this.getQuotaBlocks().map(b => b.agent), ...this.paused.keys()]);
    const replace = (reason: string) => {
      const next = scheduler?.replacement(sub, blocked());
      if (!next) return false;
      const old = sub.assignee;
      sub.assignee = next;
      store.save(state);
      callbacks?.onSystemNote?.(`[${sub.id}] ${old} → ${next}（${reason}，沿用原工作区）`, "team-scheduler");
      options.prompt += "\n你正在接手已有的任务，请先检查工作区已有修改，保留已完成的部分，不重复执行。";
      return true;
    };
    if (!scheduler && !this.participants().includes(sub.assignee)) {
      const next = (await this.getAvailableAgents())[0];
      if (!next) throw Error("没有可用助手接手 " + sub.id);
      sub.assignee = next;
      store.save(state);
    }
    if (scheduler && (!scheduler.candidates.some(c => c.id === sub.assignee) || blocked().has(sub.assignee))) {
      if (!replace("原执行端不可用")) {
        state.reason = "没有可用的 Agent 接手 " + sub.id;
        callbacks?.onTeamEvent?.({ type: "step", id: sub.id, agent: sub.assignee, state: "失败" });
        return { agent: sub.assignee, ok: false, text: "", error: state.reason, thinking: "", toolCalls: [], durationMs: 0 };
      }
    }
    const attempt = async () => {
      const agent = sub.assignee;
      const provider = this.providers[agent];
      const model = this.selectedModel(agent);
      const emit = callbacks?.onTeamEvent;
      emit?.({ type: "step", id: sub.id, agent, state: kind === "fix" ? "修复" : "开发" });
      let result: RunTurnResult;
      try {
        result = await observeTeamTurn(emit, options, opts => provider.runTurn(opts), sub.id);
        if (result.ok && !result.text.trim() && !result.permissionDenials?.length) {
          result = { ...result, ok: false, error: "执行助手未返回有效说明，无法确认完成。" };
        }
      } catch (error) {
        emit?.({ type: "step", id: sub.id, agent, state: options.signal?.aborted ? "中断" : "失败" });
        throw error;
      }
      emit?.({ type: "step", id: sub.id, agent, state: options.signal?.aborted ? "中断" : describeTurnProblem(result) ? "失败" : "完成" });
      if (scheduler && !result.notDispatched && !options.signal?.aborted && !result.permissionDenials?.length && !isQuotaError(result.error) && !accountFailure(result.error) &&
          !/permission denied|not authorized|forbidden|cancelled|canceled|已取消|权限不足|拒绝访问/i.test(result.error ?? "")) {
        state.attempts ??= [];
        state.attempts.push({ agent, model: result.modelUsed || model, kind: classifyTask(sub), ok: result.ok });
        state.attempts = state.attempts.slice(-100);
      }
      return result;
    };
    let result = await attempt();
    if (scheduler && this.budget.canStart() && !options.signal?.aborted) {
      const reason = result.notDispatched && blocked().has(sub.assignee) ? "排队期间执行端不可用"
        : state.isolated && !result.notDispatched ? handoffReason(result) : undefined;
      if (reason && replace(reason)) result = await attempt();
    }
    const problem = describeTurnProblem(result);
    if (problem) state.reason = sub.title + " · " + problem;
    if (!state.isolated && !options.signal?.aborted && !problem) {
      state.replies[key] = headAndTail(result.text, 2000);
      if (kind === "fix") state.replies["exec:" + sub.id] = state.replies[key];
      store.save(state);
    }
    callbacks?.onAgentResult?.(result, "team-" + kind + ":" + sub.id);
    return result;
  }

  private async runTeamSequential(
    subtasks: TeamSubtask[], run: TeamRun,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<{ summaries: string[]; problems: TeamProblem[] }> {
    callbacks?.onSystemNote?.(
      `[阶段 2/3] 正在按序执行 ${subtasks.length} 个子任务...`,
      "team-exec"
    );

    const executionSummaries: string[] = [];
    const problems: TeamProblem[] = [];
    for (const sub of subtasks) {
      if (signal?.aborted) break;
      if (sub.dependsOn?.some(id => problems.some(p => p.sub.id === id))) {
        callbacks?.onTeamEvent?.({ type: "step", id: sub.id, agent: sub.assignee, state: "阻塞" });
        problems.push({ sub, problem: "前置任务未完成" });
        callbacks?.onSystemNote?.(sub.id + " 因前置任务未完成而阻塞", "team");
        continue;
      }
      callbacks?.onSystemNote?.(
        `→ 派发子任务 [${sub.id}] "${sub.title}" 给 ${AGENT_META[sub.assignee].name}...`,
        "team-exec"
      );
      const priorNotes =
        executionSummaries.length > 0
          ? `前置子任务完成情况：\n${executionSummaries.join("\n\n")}`
          : undefined;

      const res = await this.runSavedStep(run, sub, "exec", callbacks, {
        prompt: sub.prompt,
        systemContext: priorNotes,
        cwd: this.cwd,
        mode: "write",
        freshSession: true,
        signal,
        onEvent: callbacks?.onStreamEvent,
      });
      const problem = signal?.aborted ? undefined : describeTurnProblem(res);
      if (problem) problems.push({ sub, problem });
      // Later subtasks see this too, so they do not build on work that never happened.
      executionSummaries.push(teamSubtaskSection(sub, res, problem).join("\n"));
    }
    return { summaries: executionSummaries, problems };
  }

  /**
   * Tell the user which subtasks did not get done. Returns true when none of them did,
   * in which case cross-verification is pointless and skipped.
   */
  private reportTeamProblems(
    subtasks: TeamSubtask[],
    problems: TeamProblem[],
    callbacks?: OrchestratorCallbacks
  ): boolean {
    if (problems.length === 0) return false;
    const allFailed = problems.length === subtasks.length;
    callbacks?.onSystemNote?.(
      [
        allFailed
          ? `⚠ 全部 ${subtasks.length} 个子任务都未能完成，已跳过交叉验收：`
          : `⚠ ${problems.length}/${subtasks.length} 个子任务未能完成，验收时将重点核实：`,
        ...problems.map((p) => `  [${p.sub.id}] ${p.sub.title} (${AGENT_META[p.sub.assignee].name})：${p.problem}`),
      ].join("\n"),
      "team-exec"
    );
    return allFailed;
  }

  private async runTeamParallel(
    task: string,
    subtasks: TeamSubtask[],
    leases: Map<string, WorktreeLease>,
    finalizedOut: Map<string, FinalizedLease>,
    run: TeamRun,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<boolean> {
    const { state, store, scheduler } = run;
    callbacks?.onSystemNote?.(
      `[阶段 2/3] 已启用 Git Worktree 隔离并发执行 (${subtasks.length} 个独立分支工作区)...`,
      "team-exec"
    );

    // Wait only on direct parents, but always drain siblings before cleanup.
    const dispatch = async (perform: (sub: TeamSubtask, parents: string[]) => Promise<boolean>) => {
      const jobs = new Map<string, Promise<boolean>>();
      for (const sub of subtasks) {
        const parents = sub.dependsOn ?? [];
        jobs.set(sub.id, (async () => {
          const ready = await Promise.all(parents.map(id => jobs.get(id)!));
          if (signal?.aborted) return false;
          const block = (reason: string) => {
            callbacks?.onTeamEvent?.({ type: "step", id: sub.id, agent: sub.assignee, state: "阻塞" });
            callbacks?.onSystemNote?.(sub.id + " 阻塞：" + reason, "team");
            return false;
          };
          if (ready.includes(false)) return block("前置任务未完成");
          try {
            const lease = leases.get(sub.id)!;
            const inputs = parents.map(id => finalizedOut.get(id)!);
            this.worktrees.inherit(lease, inputs);
            if (parents.length) {
              const record = state.branches.find(b => b.sub === sub.id)!;
              if (parents.length === 1) lease.inherited = inputs[0].tip ?? lease.baseSha;
              else if (!lease.inherited && !state.started.includes("exec:" + sub.id)) {
                const head = runGit(lease.path, ["rev-parse", "--verify", "HEAD"]);
                if (!head.ok) throw Error("无法确定依赖基线");
                lease.inherited = head.stdout;
              }
              record.inherited = lease.inherited;
              store.save(state);
            }
          } catch (err) {
            state.reason = String(err).slice(0, 500);
            return block(state.reason);
          }
          return perform(sub, parents);
        })());
      }
      await waitForTeamTasks([...jobs.values()]);
    };
    const saveBranch = (sub: TeamSubtask, fin: FinalizedLease, res?: RunTurnResult, fix = false) => {
      finalizedOut.set(sub.id, fin);
      const record = state.branches.find(b => b.sub === sub.id)!;
      const key = (fix ? "fix:" + state.round + ":" : "exec:") + sub.id;
      if (fin.error) {
        state.reason = sub.title + " · " + fin.error.slice(0, 300);
        record.finalized = false;
        if (res) delete state.replies[key];
        callbacks?.onTeamEvent?.({ type: "step", id: sub.id, agent: sub.assignee, state: "失败" });
        callbacks?.onSystemNote?.(state.reason, "team");
      } else {
        record.tip = fin.tip;
        record.finalized = true;
        if (res && !signal?.aborted && !describeTurnProblem(res)) {
          state.replies[key] = headAndTail(res.text, 2000);
          if (fix) state.replies["exec:" + sub.id] = state.replies[key];
        }
      }
      store.save(state);
    };
    const results: RunTurnResult[] = [];
    await dispatch(async (sub, parents) => {
      const lease = leases.get(sub.id)!;
      const res = await this.runSavedStep(run, sub, "exec", callbacks, {
        prompt: sub.prompt + "\n\n只修改负责模块的文件（参考：" + (sub.filesHint?.join(", ") || "按需") + "）。",
        systemContext: parents.length ? "以下上游任务的提交已合入当前分支：\n" +
          parents.map(id => id + "：" + state.replies["exec:" + id]).join("\n") : undefined,
        cwd: lease.path,
        trustLease: () => this.access?.trustsLease(lease.path) ?? false,
        mode: "write",
        freshSession: true,
        signal,
        onEvent: callbacks?.onStreamEvent,
      });
      results[subtasks.indexOf(sub)] = res;
      const fin = this.worktrees.finalizeLease(lease, ("xagent team: " + sub.title).slice(0, 200));
      saveBranch(sub, fin, res);
      return !fin.error && !describeTurnProblem(res);
    });
    if (signal?.aborted || finalizedOut.size !== subtasks.length) return false;
    const finalized = subtasks.map(sub => finalizedOut.get(sub.id)!);

    const problems: TeamProblem[] = [];
    subtasks.forEach((sub, idx) => {
      const problem = describeTurnProblem(results[idx]);
      if (problem) problems.push({ sub, problem });
    });
    if (this.reportTeamProblems(subtasks, problems, callbacks)) return false;

    const fixReplies = new Map<string, RunTurnResult>();
    let fixProblems: TeamProblem[] = [];
    const buildRequest = async (previous: TeamIssue[]) => {
      const note = (message: string) => callbacks?.onSystemNote?.(message, "team-integration");
      callbacks?.onTeamEvent?.({ type: "phase", phase: "集成" });
      let checked = false;
      const onCommand = (command: string) => {
        checked = true;
        callbacks?.onTeamEvent?.({ type: "check", command });
      };
      const report = await this.worktrees.integrate(
        finalized, cwd => checkIntegration(cwd, note, signal, onCommand), signal
      );
      callbacks?.onTeamEvent?.({
        type: "integration",
        state: signal?.aborted ? "中断" : !report.ok ? "失败" : !report.message ? "无改动"
          : checked ? "检查通过" : "试合并通过",
      });
      if (report.message) note(report.message);
      if (!report.ok) state.reason = report.message.slice(0, 300);
      const incomplete = finalized.filter(f => f.incomplete);
      if (incomplete.length) {
        state.reason = "差异无法完整展示，不能自动通过验收。请手动核查分支 " + incomplete.map(f => f.lease.branchName).join("、");
        note(state.reason);
      }
      const sections = subtasks.map((sub, idx) => {
        const fin = finalized[idx];
        const changeInfo = fin.error
          ? `⚠ 提交失败（改动仍保留在 \`${fin.lease.path}\`）：${fin.error}`
          : fin.hasChanges && fin.diff
          ? `改动 diff（相对基线 ${(fin.lease.inherited ?? fin.lease.baseSha).slice(0, 8)}）：\n\`\`\`diff\n${fin.diff}\n\`\`\``
          : "（该子任务未产生任何文件改动）";
        const problem = problems.find((p) => p.sub.id === sub.id)?.problem;
        const [header, ...rest] = teamSubtaskSection(sub, results[idx], problem);
        const fixReply = fixReplies.get(sub.id);
        return [
          header,
          `隔离分支: \`${fin.lease.branchName}\` (目录: \`${fin.lease.path}\`)`,
          ...rest,
          ...(fixReply ? [`修复轮回复:\n${headAndTail(fixReply.text, 2000)}`] : []),
          changeInfo,
        ].join("\n");
      });
      return {
        ready: report.ok && !incomplete.length && !problems.length && !fixProblems.length,
        body: [
          "各执行 Agent 已在各自独立的 Git Worktree 分支中并发完成以下子任务。",
          "注意：这些改动**尚未合并**到当前工作区，当前工作区代码仍是改动前的基线；请以下方各分支的 diff（及附加的 worktree 目录）为准进行审查。",
          sections.join("\n\n"),
          ...(report.message ? ["集成验证结果（日志仅供诊断，请将冲突或失败归到对应子任务）：", report.message] : []),
          ...problemLinesForVerifier([...problems, ...fixProblems]),
          ...recheckLines(previous),
          "\n请以只读审查者身份：",
          "1. 验证各分支改动合起来是否完整满足需求；",
          "2. 指出遗漏、潜在 Bug，以及分支之间是否存在冲突或需要额外整合的地方；",
          "3. 给出建议的合并顺序与简洁的最终交付总结。",
        ],
        addDirs: finalized.filter((f) => !f.error && f.hasChanges).map((f) => f.lease.path),
      };
    };

    return this.runTeamVerifyLoop(
      state, store, task,
      subtasks,
      scheduler,
      buildRequest,
      async (toFix) => {
        fixProblems = [];
        const grouped = new Map(groupIssuesBySubtask(subtasks, toFix));
        const refreshed = new Set<string>();
        await dispatch(async (sub, parents) => {
          const issues = grouped.get(sub);
          refreshed.add(sub.id);
          if (!issues) {
            if (parents.length) {
              const fin = this.worktrees.finalizeLease(leases.get(sub.id)!, "xagent team: sync dependencies");
              finalized[subtasks.indexOf(sub)] = fin;
              saveBranch(sub, fin);
            }
            return !finalizedOut.get(sub.id)?.error && !problems.some(p => p.sub.id === sub.id);
          }
          const idx = subtasks.indexOf(sub);
          const lease = leases.get(sub.id)!;
          // If this turn throws, cleanup must save any partial edits, not reuse the old commit.
          finalizedOut.delete(sub.id);
          const res = await this.runSavedStep(run, sub, "fix", callbacks, {
            prompt: `${buildTeamFixPrompt(task, sub, issues)}\n\n注意：请只修改与你负责模块相关的文件（参考：${(sub.filesHint ?? []).join(", ") || "按需"}）。`,
            cwd: lease.path,
            trustLease: () => this.access?.trustsLease(lease.path) ?? false,
            mode: "write",
            freshSession: true,
            signal,
            onEvent: callbacks?.onStreamEvent,
          });
          fixReplies.set(sub.id, res);
          const problem = signal?.aborted ? undefined : describeTurnProblem(res);
          if (problem) fixProblems.push({ sub, problem });
          else if (!signal?.aborted) {
            const index = problems.findIndex(p => p.sub.id === sub.id);
            if (index >= 0) problems.splice(index, 1);
          }
          const fin = this.worktrees.finalizeLease(lease, `xagent team fix: ${sub.title}`.slice(0, 200));
          finalized[idx] = fin;
          saveBranch(sub, fin, res, true);
          return !problem && !fin.error;
        });
        if (!signal?.aborted && refreshed.size !== subtasks.length) throw new Error(state.reason || "上游修复未完成，已暂停下游任务。");
      },
      callbacks,
      signal
    );
  }

  private cleanupLeases(
    leases: Map<string, WorktreeLease>,
    finalized: Map<string, FinalizedLease>,
    passed: boolean,
    state: TeamState,
    store: TeamStore,
    callbacks?: OrchestratorCallbacks
  ): void {
    const kept: string[] = [];
    const leftOnDisk: string[] = [];
    for (const [subId, lease] of leases) {
      // Not finalized means the run threw or was aborted before commit: try once more now.
      const fin =
        finalized.get(subId) ?? this.worktrees.finalizeLease(lease, "xagent team: partial work");
      if (fin.error) {
        leftOnDisk.push(`\`${lease.path}\`（分支 \`${lease.branchName}\`）`);
        continue;
      }
      if (fin.tip) {
        state.branches.find(b => b.sub === subId)!.tip = fin.tip;
        store.save(state);
      }
      let reason = "";
      if (!this.worktrees.removeLease(lease, passed && !fin.hasChanges, false, message => { reason = message; })) {
        leftOnDisk.push(`\`${lease.path}\`（分支 \`${lease.branchName}\`）${reason}`);
      }
      if (fin.hasChanges && fin.tip) kept.push(fin.tip);
    }

    const lines: string[] = [];
    if (!passed) {
      lines.push("验证未通过或未完成，已保留任务分支，请先核查：", ...Array.from(leases.values(), l => l.branchName));
    } else if (kept.length > 0) {
      lines.push(
        "以下提交已通过验收，确认无误后可在当前工作区合并：",
        ...kept.map((b) => `  git merge ${b}`)
      );
    } else {
      lines.push("各子任务均未产生分支提交。");
    }
    if (leftOnDisk.length > 0) {
      lines.push("以下 Worktree 或分支提交或清理未完成，请核查：", ...leftOnDisk.map((p) => `  ${p}`));
    }
    callbacks?.onSystemNote?.(lines.join("\n"), "team-exec");
  }

  // Phase 3: cross-model verification, answered in a schema so issues can be handed back.
  private async runTeamVerify(
    task: string,
    subtasks: TeamSubtask[],
    reviewer: AgentId,
    bodyLines: string[],
    addDirs: string[],
    round: number,
    ready: boolean,
    state: TeamState,
    callbacks?: OrchestratorCallbacks,
    signal?: AbortSignal
  ): Promise<TeamVerdict | undefined> {
    callbacks?.onSystemNote?.(
      round === 0
        ? subtasks.every(s => s.assignee === reviewer)
          ? `[阶段 3/3] 由 ${AGENT_META[reviewer].name} 自审本轮改动。`
          : `[阶段 3/3] 正在由异构模型 (${AGENT_META[reviewer].name}) 对完成的改动进行交叉验收审查...`
        : `[复验 ${round}] 由 ${AGENT_META[reviewer].name} 复验修复后的改动...`,
      "team-verify"
    );

    const verifyRes = await observeTeamTurn(callbacks?.onTeamEvent, {
      prompt: [`原始需求：\n${task}\n`, ...bodyLines, ...teamVerifyInstructions(subtasks)].join("\n"),
      outputSchema: teamVerifyJsonSchema(subtasks.map((s) => s.id)),
      cwd: this.cwd,
      addDirs,
      mode: "readonly",
      freshSession: true,
      signal,
      // The answer is JSON; the rendered verdict is shown through onAgentResult instead.
      onEvent: withoutAnswerText(callbacks?.onStreamEvent),
    }, opts => this.providers[reviewer].runTurn(opts));

    if (ready && state.isolated) {
      for (const branch of state.branches) {
        const ref = runGit(this.cwd, ["rev-parse", "--verify", "refs/heads/xagent/" + branch.id]);
        if (!ref.ok || ref.stdout !== (branch.tip ?? branch.baseSha)) {
          state.reason = "验收期间分支已变化，停止验收：xagent/" + branch.id;
          callbacks?.onSystemNote?.(state.reason, "team-verify");
          callbacks?.onAgentResult?.({ ...verifyRes, ok:false, error:state.reason, text:"", notStreamed:true }, "team-verify");
          return undefined;
        }
      }
    }
    const denied = verifyRes.permissionDenials ?? [];

    // A refused optional web lookup need not invalidate a complete local review.
    // Never discount a denied read, or an unknown tool in the final attempt.
    const blocked = readBlocked(verifyRes);
    if (denied.length && !blocked) callbacks?.onSystemNote?.("验收存在早期命令或可选联网操作被拒，已保留记录。", "team-verify");
    if (blocked) {
      callbacks?.onSystemNote?.("验收时有操作被拒绝，无法确认通过。", "team-verify");
      callbacks?.onAgentResult?.({ ...verifyRes, ok: false, error: "验收权限不足", notStreamed: true }, "team-verify");
      return undefined;
    }
    const verdict = verifyRes.ok ? extractTeamVerdict(verifyRes.structured, verifyRes.text, subtasks) : undefined;
    const shown = !ready && verdict && !issuesToFix(verdict).length
      ? "验收未通过：执行、提交、集成检查或差异完整性存在阻塞。模型未报告额外必修项。"
      : verdict ? renderTeamVerdict(verdict, subtasks) : verifyRes.text;
    if (verifyRes.ok && shown.trim().length > 0) {
      this.blackboard.recordTurn(reviewer, `[Team] ${task}`, shown, { inNativeSession: false });
    }
    callbacks?.onAgentResult?.({ ...verifyRes, ok: verifyRes.ok && ready, text: shown, notStreamed: true }, "team-verify");
    if (verifyRes.ok && !verdict) {
      callbacks?.onSystemNote?.(
        `${AGENT_META[reviewer].name} 没有按要求的结构给出验收结果，无法自动修复，请根据上面的验收意见手动处理。`,
        "team-verify"
      );
    }
    return verdict;
  }

}
