import { AGENT_META, type AgentId } from "../types.js";

/** Keep the opening context and the final conclusion within a fixed budget. */
export function headAndTail(value: string, limit: number): string {
  if (limit <= 5) return value.slice(0, Math.max(0, limit));
  if (value.length <= limit) return value;
  const half = Math.floor((limit - 5) / 2);
  return value.slice(0, half) + "\n...\n" + value.slice(half + 5 - limit);
}

export interface BlackboardEntry {
  seq: number;
  userPrompt: string;
  agent: AgentId;
  responseSummary: string;
  timestamp: number;
  /** True when the turn ran inside the agent's persistent native session (so that agent already remembers it). */
  inNativeSession: boolean;
}

export interface RecordTurnOptions {
  /**
   * Whether the turn ran inside the agent's persistent native session.
   * Fresh one-off runs (council / review / team) must pass `false`: the agent's
   * ongoing session never saw them, so they must still be handed off to it later.
   */
  inNativeSession?: boolean;
}

/**
 * Tracks cross-agent conversation history with per-agent cursors.
 * Each official CLI maintains its own native session (`--resume` / daemon),
 * so an agent ONLY receives missed turns produced while talking to *other* agents.
 * This preserves seamless multi-agent continuity while saving subscription quota.
 */
export class SharedBlackboard {
  private entries: BlackboardEntry[] = [];
  private agentCursor: Record<AgentId, number> = {
    claude: 0,
    codex: 0,
    agy: 0,
  };
  private seqCounter = 0;
  private retainedChars = 0;
  private readonly maxChars: number;

  constructor(maxChars = 6000) {
    this.maxChars = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 6000;
  }

  public recordTurn(
    agent: AgentId,
    userPrompt: string,
    responseText: string,
    options: RecordTurnOptions = {}
  ): void {
    const inNativeSession = options.inNativeSession ?? true;
    this.seqCounter += 1;
    if (!this.maxChars) return;
    const trimmedResponse = headAndTail(responseText, 1800);

    this.entries.push({
      seq: this.seqCounter,
      userPrompt: headAndTail(userPrompt, 600),
      agent,
      responseSummary: trimmedResponse,
      timestamp: Date.now(),
      inNativeSession,
    });

    // Handoffs only use the newest suffix. Bound retained history as well as formatted output.
    const size = (e: BlackboardEntry) => e.userPrompt.length + e.responseSummary.length + 16;
    this.retainedChars += size(this.entries[this.entries.length - 1]);
    while (this.entries.length > 1 && this.retainedChars - size(this.entries[0]) >= this.maxChars) {
      this.retainedChars -= size(this.entries.shift()!);
    }

    // Only a native-session turn means the agent now has everything up to this point
    // (the delta handoff it just received plus its own answer) in its own memory.
    if (inNativeSession) {
      this.agentCursor[agent] = this.seqCounter;
    }
  }

  public buildDeltaHandoff(targetAgent: AgentId, limit = this.maxChars): string | undefined {
    const lastSeen = this.agentCursor[targetAgent] ?? 0;
    const unseen = this.entries.filter(
      (e) => e.seq > lastSeen && !(e.agent === targetAgent && e.inNativeSession)
    );
    return this.formatHandoff(
      unseen,
      "以下是当前会话中其他协作 Agent 刚刚完成的对话摘要（供你衔接上下文，无需重复执行已完成操作）：", limit
    );
  }

  /**
   * Everything recorded so far, including the target's own turns: for when the target's
   * native session was lost or replaced and it remembers nothing of this conversation.
   */
  public buildFullHandoff(limit = this.maxChars): string | undefined {
    return this.formatHandoff(
      this.entries,
      "以下是本次多 Agent 会话此前的完整对话摘要（你的原生会话已重新开始，供你恢复上下文，无需重复执行已完成操作）：", limit
    );
  }

  private formatHandoff(items: BlackboardEntry[], header: string, limit: number): string | undefined {
    if (items.length === 0) {
      return undefined;
    }

    const lines: string[] = [header];

    const unique = new Map<string, BlackboardEntry>();
    for (const item of items) {
      const key = JSON.stringify([item.agent, item.userPrompt, item.responseSummary]);
      unique.delete(key);
      unique.set(key, item);
    }
    for (const item of unique.values()) {
      const label = AGENT_META[item.agent].name;
      lines.push(`\n[Turn #${item.seq}] 用户: ${item.userPrompt}`);
      lines.push(`[${label}]: ${item.responseSummary}`);
    }

    let joined = lines.join("\n");
    if (joined.length > limit) {
      const marker = "...(早期上下文已省略)\n";
      const keep = Math.min(160, Math.floor(limit / 5));
      joined = (joined.slice(0, keep) + marker + joined.slice(keep + marker.length - limit)).slice(0,limit);
    }

    return joined;
  }

  public markSynced(agent: AgentId): void {
    this.agentCursor[agent] = this.seqCounter;
  }

  public snapshot() { return this.entries.map(entry => ({ ...entry })); }

  public restore(entries: BlackboardEntry[]): void {
    this.clear();
    for (const entry of entries) {
      this.recordTurn(entry.agent,entry.userPrompt,entry.responseSummary,entry);
      const last = this.entries.at(-1);
      if (last) last.timestamp = entry.timestamp;
    }
  }

  public clear(): void {
    this.entries = [];
    this.retainedChars = 0;
    this.seqCounter = 0;
    this.agentCursor = { claude: 0, codex: 0, agy: 0 };
  }

  public getStats(): { totalTurns: number; approxChars: number } {
    const approxChars = this.entries.reduce(
      (acc, e) => acc + e.userPrompt.length + e.responseSummary.length,
      0
    );
    return {
      totalTurns: this.seqCounter,
      approxChars,
    };
  }
}
