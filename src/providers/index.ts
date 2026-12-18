import type { XAgentConfig } from "../config.js";
import type { AgentId, ProviderAdapter } from "../types.js";
import { AntigravityAdapter } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";

export function createProviders(config: XAgentConfig): Record<AgentId, ProviderAdapter> {
  return {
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
      model: config.models.agy,
      effort: config.efforts.agy,
      persistOneOffSessions: config.persistOneOffSessions,
      autoSwitchModelOnQuota: config.autoSwitchModelOnQuota,
    }),
  };
}

export { ClaudeCodeAdapter } from "./claude.js";
export { CodexAdapter } from "./codex.js";
export { AntigravityAdapter } from "./antigravity.js";
