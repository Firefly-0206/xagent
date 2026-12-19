import { parseEffortLevel, resolveModelInput } from "./models.js";
import type { AgentId, EffortLevel, PermissionMode } from "./types.js";

export class UsageError extends Error {}

const commands = ["doctor", "ask", "review", "council", "team", "tasks", "resume", "retry",
  "update", "scheduler", "memory", "mcp-install", "mcp-server"];

function parseAsk(args: string[]) {
  let agent: AgentId | undefined;
  let mode: PermissionMode | undefined;
  let effortOverride: EffortLevel | undefined;
  let model: string | undefined;
  const seen = new Set<string>();
  const parts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      parts.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      parts.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    const flag = key === "-a" ? "--agent" : key === "-m" ? "--mode" : key;
    if (!["--agent", "--mode", "--effort", "--model"].includes(flag)) {
      throw new UsageError(`ask 不支持选项 ${key}。以 - 开头的正文请放在 -- 后。`);
    }
    if (seen.has(flag)) throw new UsageError(`请勿重复指定 ${flag}。`);
    seen.add(flag);
    const value = (eq < 0 ? args[++i] : arg.slice(eq + 1))?.trim();
    if (!value || value.startsWith("-")) throw new UsageError(`${flag} 缺少有效参数。`);
    const lower = value.toLowerCase();
    if (flag === "--agent") {
      if (lower !== "claude" && lower !== "codex" && lower !== "agy") {
        throw new UsageError("--agent 仅支持 claude、codex 或 agy。");
      }
      agent = lower;
    } else if (flag === "--mode") {
      if (lower !== "readonly" && lower !== "write") {
        throw new UsageError("--mode 仅支持 readonly 或 write。");
      }
      mode = lower;
    } else if (flag === "--effort") {
      const effort = parseEffortLevel(value);
      if (!effort) throw new UsageError("--effort 仅支持 low、medium、high、xhigh、max 或 default。");
      if (effort !== "default") effortOverride = effort;
    } else {
      model = value;
    }
  }
  const prompt = parts.join(" ").trim();
  if (!prompt) throw new UsageError("用法：xagent ask [选项] <问题>");
  const resolved = model ? resolveModelInput(model, agent) : undefined;
  return { prompt, mode, agent: agent ?? resolved?.agent, modelOverride: resolved?.modelId, effortOverride };
}

export function parseCli(argv: string[]) {
  const [sub, ...args] = argv;
  if (sub !== undefined && !commands.includes(sub)) throw new UsageError(`未知命令 ${sub}，请运行 xagent --help。`);
  if (sub === "ask") return { sub, args, ask: parseAsk(args) };
  if (sub === "update") {
    if (args.length !== 1 || args[0] !== "--check") throw new UsageError("用法：xagent update --check");
  } else if (sub !== "memory") {
    const separator = args.indexOf("--");
    const option = args.slice(0, separator < 0 ? args.length : separator).find(v => v.startsWith("-"));
    if (option) throw new UsageError(`${sub} 不支持选项 ${option}。以 - 开头的正文请放在 -- 后。`);
    if (separator >= 0) args.splice(separator, 1);
    if (["doctor", "scheduler", "mcp-install", "mcp-server"].includes(sub) && args.length) {
      throw new UsageError(`用法：xagent ${sub}`);
    }
    if (["tasks", "resume", "retry"].includes(sub) && (args.length > 1 || args[0]?.trim() === "")) {
      throw new UsageError(`用法：xagent ${sub} [ID]`);
    }
    if ((sub === "team" || sub === "council") && !args.join(" ").trim()) {
      throw new UsageError(`用法：xagent ${sub} <任务内容>`);
    }
  }
  return { sub, args };
}
