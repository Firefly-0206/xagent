import { claudeModel } from "../agents.js";
import type { XAgentConfig } from "../config.js";
import type { AgentId, ProviderAdapter } from "../types.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";

export function createProviders(config: XAgentConfig): Record<AgentId, ProviderAdapter> {
  const providers: Record<AgentId, ProviderAdapter> = {
    claude: new ClaudeCodeAdapter({
      binaryPath: config.binaries.claude,
      model: config.models.claude,
      effort: config.efforts.claude,
      persistOneOffSessions: config.persistOneOffSessions,
    }),
    codex: new CodexAdapter({
      binaryPath: config.binaries.codex,
      model: config.models.codex,
      effort: config.efforts.codex,
      persistOneOffSessions: config.persistOneOffSessions,
    }),
    agy: new AntigravityAdapter({
      agyBinaryPath: config.binaries.agy,
      pythonBinaryPath: config.binaries.python,
      model: config.disableAgyClaude && (!config.models.agy || claudeModel(config.models.agy)) ? "gemini-helium" : config.models.agy,
      effort: config.efforts.agy,
      persistOneOffSessions: config.persistOneOffSessions,
      autoSwitchModelOnQuota: !config.disableAgyClaude && config.autoSwitchModelOnQuota,
    }),
  };
  for (const provider of Object.values(providers)) guardTurns(provider, config.idleTimeoutMs);
  if (config.disableAgyClaude) {
    const run = providers.agy.runTurn.bind(providers.agy);
    providers.agy.runTurn = opts => {
      const model = opts.modelOverride || providers.agy.getModel() || "gemini-helium";
      if (claudeModel(model)) throw Error("AGY 内置 Claude 已禁用。");
      return run({ ...opts, modelOverride: model });
    };
  }
  return providers;
}

/** Never replay a failed write automatically. Start clean on the next user turn. */
export function guardTurns(provider: ProviderAdapter, idleMs = 0): void {
  const run = provider.runTurn.bind(provider);
  provider.runTurn = async opts => {
    const previous = !opts.freshSession && provider.getSessionId();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const refresh = () => {
      clearTimeout(timer);
      if (idleMs && !controller.signal.aborted) {
        timer = setTimeout(() => { timedOut = true; cancel(); }, idleMs);
      }
    };
    if (opts.signal?.aborted) cancel();
    else opts.signal?.addEventListener("abort", cancel, { once: true });
    try {
      refresh();
      const result = await run({ ...opts, signal: controller.signal, onEvent(event) {
        refresh();
        opts.onEvent?.(event);
      } });
      if (timedOut) {
        const message = "助手超过空闲时间限制，已取消本轮。";
        opts.onEvent?.({ type: "error", agent: provider.id, message });
        return { ...result, ok: false, error: message };
      }
      if (previous && !result.ok && !controller.signal.aborted &&
          /(?:session|conversation|thread|rollout).{0,100}(?:not found|does not exist|expired|deleted)|no (?:conversation|session|thread|rollout) found/i.test(result.error ?? "") &&
          provider.getSessionId() === previous) {
        await provider.resetSession();
        opts.onEvent?.({ type: "error", agent: provider.id, message: "原会话已失效，下次将创建新会话。未重试本轮操作。" });
      }
      if (result.ok && !result.text.trim() && result.structured == null && !result.permissionDenials?.length) {
        const message = "客户端没有返回有效回答，请检查客户端输出格式。";
        opts.onEvent?.({ type: "error", agent: provider.id, message });
        return { ...result, ok: false, error: message };
      }
      return result;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", cancel);
    }
  };
}

export { ClaudeCodeAdapter } from "./claude.js";
export { CodexAdapter } from "./codex.js";
export { AntigravityAdapter } from "./antigravity.js";
