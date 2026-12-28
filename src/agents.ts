import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentId } from "./types.js";
import type { XAgentConfig } from "./config.js";

export const turnAgents = new AsyncLocalStorage<AgentId[]>();
export const turnEnvironment = () => {
  const ids = turnAgents.getStore();
  return ids ? { XAGENT_ALLOWED_AGENTS: ids.join(",") } : {};
};

export const AGENTS: AgentId[] = ["claude", "codex", "agy"];
export type Selection = { agents?: string; preset?: string };

export function roster(values: string[]): AgentId[] {
  if (!values.length || values.some(v => !AGENTS.includes(v as AgentId)) ||
    new Set(values).size !== values.length) throw Error("请选择不重复的助手：claude、codex、agy，至少保留一位。");
  return values as AgentId[];
}

export function editRoster(current: AgentId[], args: string[]): AgentId[] {
  const [action, ...members] = args;
  if (action === "all" && !members.length) return [...AGENTS];
  const ids = roster(members.flatMap(v => v.split(",")));
  if (action === "only") return ids;
  if (action === "enable") return [...new Set([...current, ...ids])];
  if (action === "disable") return roster(current.filter(a => !ids.includes(a)));
  throw Error("用法：agents [only|enable|disable] <助手...> 或 agents all");
}

// Parse leading switches only. Everything after -- is literal user text.
export function splitSelection(args: string[]) {
  const rest = [...args];
  const selection: Selection = {};
  while (/^--(?:agents|preset)(?:=|$)/.test(rest[0] ?? "")) {
    const [flag, inline] = rest.shift()!.split(/=(.*)/);
    const value = inline ?? rest.shift();
    if (selection.agents || selection.preset || !value?.trim() || value.startsWith("-")) {
      throw Error("请只指定一次 --agents codex,agy 或 --preset 名称。");
    }
    if (flag === "--agents") selection.agents = roster(value.split(",")).join(",");
    else selection.preset = value;
  }
  return { selection, rest };
}

export function selectAgents(enabled: AgentId[], config: XAgentConfig, selection: Selection): AgentId[] {
  const { agents, preset } = selection;
  if (!agents && !preset) return enabled;
  const ids = agents ? roster(agents.split(",")) : config.teams && Object.hasOwn(config.teams, preset!)
    ? config.teams[preset!] : undefined;
  if (!ids) throw Error("未找到协作预设：" + preset);
  for (const id of ids) if (!enabled.includes(id)) throw Error(id + " 已禁用，请先调整 /agents。");
  return roster(ids);
}

export function accountFailure(error = ""): string | undefined {
  if (/account (?:has been |is )?(?:banned|suspended|disabled|deactivated|restricted)|(?:账号|账户).{0,8}(?:封禁|停用|受限)/i.test(error)) return "账号受限";
  if (/not (?:logged|signed) in|please (?:log|sign) in|未登录/i.test(error)) return "未登录";
  if (/authentication (?:failed|required)|(?:oauth|access|refresh) token (?:has )?expired|invalid_grant|登录失效/i.test(error)) return "登录失效";
  return undefined;
}

export function claudeModel(model = "") {
  return /(?:^|[/:_\s-])(?:claude|opus|sonnet|haiku|fable)(?:$|[.:/_\s-])/i.test(model);
}
