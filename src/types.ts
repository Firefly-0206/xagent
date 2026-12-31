export type AgentId = "claude" | "codex" | "agy";

export type PermissionMode = "readonly" | "write";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentMeta {
  id: AgentId;
  name: string;
  vendor: string;
  color: string;
  badgeColor: string;
  quotaSource: string;
}

export const AGENT_META: Record<AgentId, AgentMeta> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    color: "#E07A5F",
    badgeColor: "yellow",
    quotaSource: "Claude Pro / Max Official CLI",
  },
  codex: {
    id: "codex",
    name: "Codex",
    vendor: "OpenAI",
    color: "#10B981",
    badgeColor: "green",
    quotaSource: "ChatGPT Plus / Pro Official CLI",
  },
  agy: {
    id: "agy",
    name: "Antigravity",
    vendor: "Google",
    color: "#60A5FA",
    badgeColor: "cyan",
    quotaSource: "Antigravity Official SDK / CLI",
  },
};

export type StreamEvent =
  | {
      type: "init";
      agent: AgentId;
      sessionId?: string;
      model?: string;
    }
  | {
      type: "thinking";
      agent: AgentId;
      text: string;
    }
  | {
      type: "text";
      agent: AgentId;
      text: string;
    }
  | {
      type: "tool_call";
      agent: AgentId;
      toolName: string;
      summary: string;
    }
  | {
      type: "tool_result";
      agent: AgentId;
      /** Name of the tool this result belongs to, when the provider reports it. */
      toolName?: string;
      summary: string;
      isError?: boolean;
    }
  | {
      type: "done";
      agent: AgentId;
      fullText: string;
      sessionId?: string;
      durationMs: number;
    }
  | {
      type: "error";
      agent: AgentId;
      message: string;
    };

export interface ProviderHealth {
  agent: AgentId;
  available: boolean;
  backend: string;
  binaryPath?: string;
  version?: string;
  readyMessage: string;
  setupHint?: string;
}

export interface RunTurnOptions {
  prompt: string;
  /** Cross-agent handoff for a turn that resumes the agent's native session (only what it missed). */
  systemContext?: string;
  /**
   * Handoff to use instead when the adapter ends up starting a brand-new native session
   * (first turn, lost or replaced session): the full shared history, since the new session
   * remembers nothing. Falls back to `systemContext` when absent.
   */
  newSessionContext?: string;
  cwd: string;
  addDirs?: string[];
  mode: PermissionMode;
  signal?: AbortSignal;
  /**
   * Run in a brand-new one-off session. Unless the adapter was configured to keep them,
   * such sessions are not persisted (they would only clutter the user's resume lists).
   */
  freshSession?: boolean;
  /**
   * JSON Schema the final answer must satisfy. Write it in the strict subset all three CLIs
   * accept: every property listed in `required` (use `["T","null"]` for optional values) and
   * `additionalProperties: false` on every object. The parsed value lands in `structured`.
   */
  outputSchema?: Record<string, unknown>;
  allowSubagents?: boolean;
  /** In-memory check supplied only for managed team worktrees. */
  trustLease?: () => boolean;
  modelOverride?: string;
  effortOverride?: EffortLevel;
  onEvent?: (event: StreamEvent) => void;
}

/** Token usage of one turn, normalised across the CLIs (see providers/usage.ts). */
export interface TurnUsage {
  tokensUnknown?: boolean;
  /** All prompt tokens, cached ones included. */
  inputTokens: number;
  /** Prompt tokens served from cache (part of inputTokens). */
  cachedInputTokens: number;
  /** All generated tokens, reasoning included. */
  outputTokens: number;
  /** Reasoning / thinking tokens (part of outputTokens). */
  reasoningTokens: number;
  /** Claude Code only: list-price estimate in USD. */
  costUsd?: number;
}

export interface ToolCallRecord {
  toolName: string;
  summary: string;
  /** Set once the tool's result arrived and reported a failure. */
  isError?: boolean;
}

export interface PermissionDenial {
  toolName: string;
  /** What was refused, e.g. the command line or file path. */
  detail: string;
}

export interface RunTurnResult {
  notDispatched?: boolean;
  agent: AgentId;
  modelUsed?: string;
  ok: boolean;
  text: string;
  thinking: string;
  toolCalls: ToolCallRecord[];
  /**
   * Actions the CLI refused for lack of permission. A turn can still be `ok` (the agent
   * answered) while the work it was asked to do never happened.
   */
  permissionDenials?: PermissionDenial[];
  /** Denials before an automatic follow-up, already included above. */
  priorPermissionDenials?: PermissionDenial[];
  usage?: TurnUsage;
  /** Produced by XAgent itself (e.g. the code-merged review): nothing was streamed, so show `text`. */
  notStreamed?: boolean;
  /** Parsed final answer when `outputSchema` was given and the CLI honoured it. */
  structured?: unknown;
  sessionId?: string;
  durationMs: number;
  error?: string;
}

export interface ProviderAdapter {
  readonly id: AgentId;
  checkHealth(): Promise<ProviderHealth>;
  runTurn(options: RunTurnOptions): Promise<RunTurnResult>;
  restoreSession?(id: string): void;
  resumableId?(): string | undefined;
  resetSession(): Promise<void>;
  getSessionId(): string | undefined;
  getModel(): string | undefined;
  setModel(model: string | undefined): void;
  getEffort(): EffortLevel | undefined;
  setEffort(effort: EffortLevel | undefined): void;
  /** Remaining quota in readable lines, for CLIs that can report it (agy). */
  getQuotaSummary?(): Promise<string | undefined>;
  /** Lowest enabled window for the active model, if reported by the provider. */
  getCachedQuotaReset?(model?: string): Date | undefined;
  getRemainingQuotaPct?(model?: string): Promise<number | undefined>;
}

export interface AgentLiveStatus {
  agent: AgentId;
  state: "idle" | "thinking" | "streaming" | "tool" | "done" | "error";
  detail?: string;
  /** Outcome of the most recent tool call (cleared when the next tool starts). */
  toolResult?: { summary: string; isError: boolean };
  previewText?: string;
  startedAt?: number;
  durationMs?: number;
}

export interface TimelineItem {
  id: string;
  role: "user" | "assistant" | "system";
  agent?: AgentId;
  modelUsed?: string;
  workflowTag?: string;
  content: string;
  toolCount?: number;
  toolErrors?: number;
  toolCalls?: ToolCallRecord[];
  durationMs?: number;
  usage?: TurnUsage;
  isError?: boolean;
  timestamp: number;
}

export interface TeamSubtask {
  fixIds?: string[];
  id: string;
  title: string;
  assignee: AgentId;
  prompt: string;
  filesHint?: string[];
  dependsOn?: string[];
}
