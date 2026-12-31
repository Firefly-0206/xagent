import { budgetSchema } from "./orchestrator/budget.js";
import { splitSelection } from "./agents.js";
import { parseEffortLevel, resolveModelInput } from "./models.js";
import type { AgentId, EffortLevel, PermissionMode } from "./types.js";

export class UsageError extends Error {}

const commands = ["queue","quota","fix","plan", "merge","budget", "usage", "agents", "models", "trust", "diff", "undo", "doctor", "auto", "ask", "review", "council", "team", "tasks", "resume", "retry",
  "update", "scheduler", "memory", "migrate", "mcp-install", "mcp-server"];

function parseAsk(args: string[], piped: boolean) {
  let agent: AgentId | undefined;
  let mode: PermissionMode | undefined;
  let effortOverride: EffortLevel | undefined;
  let model: string | undefined;
  const seen = new Set<string>();
  const parts: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--stdin" || arg === "-") {
      const key = arg === "-" ? "--stdin" : arg;
      if (seen.has(key)) throw new UsageError(`请勿重复指定 ${key}。`);
      seen.add(key);
      continue;
    }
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
  const stdin = seen.has("--stdin") || (!prompt && piped);
  if (!prompt && !stdin) throw new UsageError("用法：xagent ask [选项] <问题>");
  const resolved = model ? resolveModelInput(model, agent) : undefined;
  return { prompt, stdin, json: seen.has("--json"), mode, agent: agent ?? resolved?.agent,
    resetModel: seen.has("--model") && !resolved?.modelId, resetEffort: seen.has("--effort") && !effortOverride,
    modelOverride: resolved?.modelId, effortOverride };
}

function cleanCommand(args: string[]) {
  return args[0] === "clean" && (args.length === 1 || args[1].startsWith("-"));
}

export function parseCli(argv: string[], piped = false) {
  const end = argv.indexOf("--");
  // Validate adjacency before removing cross-command options.
  const valueFlags = new Set(["--budget","--max-calls","--max-tokens","--parallel","--fixes","--agents","--preset","--confirm"]);
  if (argv[0] === "ask") for (const f of ["--model","--effort","--agent","-a","--mode","-m"]) valueFlags.add(f);
  if (["ask","auto","team","plan","fix","council","review","resume","retry","undo"].includes(argv[0])) {
    for (let i = 1; i < (end < 0 ? argv.length : end); i++) {
      if (valueFlags.has(argv[i]) && (!argv[i+1]?.trim() || argv[i+1].startsWith("-"))) {
        throw new UsageError(argv[i] + " 缺少有效参数。");
      }
    }
  }
  const once = ["ask", "auto", "queue", "team", "plan", "resume", "retry", "undo"].includes(argv[0]) &&
    argv.slice(0, end < 0 ? argv.length : end).includes("--allow-once");
  const input = [...argv];
  if (once) input.splice(input.indexOf("--allow-once"), 1);
  const preview = ["auto","team"].includes(input[0]) && input.slice(1, input.includes("--") ? input.indexOf("--") : undefined).includes("--preview");
  if (preview) input.splice(input.indexOf("--preview"), 1);
  if (preview && once) throw new UsageError("预览不接受 --allow-once。");
  const overrides: Record<string,string | number> = {};
  if (["ask","auto","team","plan","fix","council","review","resume","retry"].includes(input[0])) {
    const flags = new Map([["--budget","strategy"],["--max-calls","calls"],["--max-tokens","tokens"],["--parallel","parallel"],["--fixes","fixes"]]);
    for (let i = 1; i < input.length && input[i] !== "--"; i++) {
      const key = flags.get(input[i]);
      if (!key) continue;
      const value = input[i+1];
      if (!value || key in overrides || (key !== "strategy" && !/^\d+$/.test(value))) throw new UsageError("预算参数错误：" + input[i]);
      overrides[key] = key === "strategy" ? value : Number(value);
      input.splice(i--,2);
    }
  }
  const budget = budgetSchema.safeParse(overrides);
  if (!budget.success) throw new UsageError("预算策略或数值超出范围。");
  let selection = {};
  if (["team", "plan", "fix", "council", "review"].includes(input[0])) {
    try {
      const parsed = splitSelection(input.slice(1));
      selection = parsed.selection;
      if (Object.keys(selection).length) {
        if (input[0] === "team" && cleanCommand(parsed.rest)) throw Error("清理不支持助手选择。");
        input.splice(1, input.length - 1, ...parsed.rest);
      }
    } catch (e) { throw new UsageError((e as Error).message); }
  }
  const literalPlan = input[0] === "plan" && input[1] === "--";
  const parsed = parseCommand(input, piped);
  if (literalPlan && (!parsed.args.join(" ").trim() || once)) throw new UsageError("plan -- 后需要只读规划正文。");
  if (once && parsed.sub === "plan" && !/^run [a-f0-9]{12}$/.test(parsed.args.join(" ")))
    throw new UsageError("仅 plan run <ID> 可使用 --allow-once。");
  if (once && parsed.sub==="queue" && !/^(start|retry|resume)$/.test(parsed.args.join(" ")))
    throw new UsageError("仅 queue start|resume|retry 可使用 --allow-once。");
  if (once && parsed.sub === "undo" && parsed.args[0] !== "--confirm") {
    throw new UsageError("请先执行 xagent undo，查看确认 ID。");
  }
  if (once && parsed.ask?.mode === "readonly") throw new UsageError("只读模式不能与 --allow-once 同时使用。");
  if (parsed.sub === "team-clean" && (preview || Object.keys(overrides).length)) throw new UsageError("清理不支持预览任务或预算选项。");
  if ((parsed.sub === "usage" && (parsed.args.length > 1 || parsed.args.some(v => !["today","week","month","project"].includes(v)))) || (parsed.sub === "budget" && parsed.args.length)) throw new UsageError("用法：xagent usage [today|week|month|project] 或 xagent budget");
  return { ...parsed, literalPlan, once, preview, selection, budget: budget.data };
}

function parseCommand(argv: string[], piped: boolean) {
  const [sub, ...args] = argv;
  if (sub !== undefined && !commands.includes(sub)) throw new UsageError(`未知命令 ${sub}，请运行 xagent --help。`);
  const body=args.join(" ").trim();
  if (sub==="queue" && body) {
    const budget=/^budget (calls|tokens) (\d+)$/.exec(body);
    const valid=budget ? budgetSchema.safeParse({[budget[1]]:Number(budget[2])}).success :
      /^(?:list|start|pause|resume|retry|skip|remove [a-f0-9]{12}|move [a-f0-9]{12} [1-9]\d*|plan (?:--after [a-f0-9]{12} )?[a-f0-9]{12}|add (?:--after [a-f0-9]{12} )?(?!--)\S[\s\S]*)$/.test(body);
    if (!valid) throw new UsageError("队列参数无效，请运行 xagent queue 查看用法。");
  }
  if (sub==="plan" && args[0]!=="--" && /^(list|show|assign|remove|run|delete|edit|deps)(?:\s|$)/.test(body) &&
      !/^(?:list|show [a-f0-9]{12}|run [a-f0-9]{12}(?: \d+)?|delete [a-f0-9]{12} confirm|remove [a-f0-9]{12} [\w-]+|assign [a-f0-9]{12} [\w-]+ (?:codex|claude|agy)|(?:edit|deps) [a-f0-9]{12} [\w-]+ \S[\s\S]*)$/.test(body))
    throw new UsageError("计划参数无效，请运行 xagent plan list 查看用法。");
  if (sub==="review" && ["--changed","--staged","--last","--task","--since","--history"].includes(args[0])) {
    if (!/^--(changed|last|staged|since [^-\s]\S*|task [a-f0-9]{12}|history)$/.test(args.join(" ")))
      throw new UsageError("审查范围参数无效。");
    return {sub,args};
  }
  if (sub==="review" && args[0]==="--" && args[1]?.startsWith("--")) args[1]="用户范围："+args[1];
  if (sub==="fix" || sub==="queue") {
    if (sub==="fix" && args.length && !/^--(all|preview|high|report .+)$/.test(args.join(" "))) throw new UsageError("修复参数无效。");
    if (sub==="queue" && args.some((v,i)=>v.startsWith("--") && !(v==="--after" && i===1 && ["add","plan"].includes(args[0]))))
      throw new UsageError("队列参数无效。");
    return {sub,args};
  }
  if (sub === "merge") {
    if (!/^[a-f0-9]{12}$/.test(args[0]) || !(args.length === 1 || args.length === 2 && args[1] === "--preview" ||
        args.length === 3 && args[1] === "--confirm" && /^[a-f0-9]{12}$/.test(args[2])))
      throw new UsageError("用法：xagent merge <任务ID> [--preview | --confirm 确认码]");
    return { sub, args };
  }
  if (sub === "ask") return { sub, args, ask: parseAsk(args, piped) };
  if (sub === "team" && cleanCommand(args)) {
    if (args.length !== 1 && (args.length !== 3 || args[1] !== "--confirm" || !/^[a-f0-9]{12}$/.test(args[2]))) {
      throw new UsageError("用法：xagent team clean [--confirm 清理码]");
    }
    return { sub: "team-clean", args };
  }
  if (sub === "migrate") {
    if (!["memory", "tasks"].includes(args[0]) ||
        !(args.length === 1 || (args.length === 3 && args[1] === "--confirm" && /^[a-f0-9]{12}$/.test(args[2])))) {
      throw new UsageError("用法：xagent migrate <memory|tasks> [--confirm 迁移码]");
    }
  } else if (sub === "trust") {
    if (args.length > 1 || (args.length && !["allow", "revoke", "status"].includes(args[0]))) {
      throw new UsageError("用法：xagent trust [status|allow|revoke]");
    }
  } else if (sub === "undo") {
    if (args.length === 1 && args[0] === "list") return { sub, args };
    if (args.length && (args.length !== 2 || args[0] !== "--confirm" || !/^[a-f0-9]{12}$/.test(args[1]))) {
      throw new UsageError("用法：xagent undo [--confirm 回退点ID]");
    }
  } else if (sub === "update") {
    if (args.length !== 1 || args[0] !== "--check") throw new UsageError("用法：xagent update --check");
  } else if (sub !== "memory") {
    const separator = args.indexOf("--");
    const option = args.slice(0, separator < 0 ? args.length : separator).find(v => v.startsWith("-"));
    if (option) throw new UsageError(`${sub} 不支持选项 ${option}。以 - 开头的正文请放在 -- 后。`);
    if (separator >= 0) args.splice(separator, 1);
    if (["quota", "doctor", "scheduler", "mcp-install", "mcp-server"].includes(sub) && args.length) {
      throw new UsageError(`用法：xagent ${sub}`);
    }
    if (["diff", "tasks", "resume", "retry"].includes(sub) && (args.length > 1 || args[0]?.trim() === "")) {
      throw new UsageError(`用法：xagent ${sub} [ID]`);
    }
    if ((sub === "auto" || sub === "team" || sub === "council") && !args.join(" ").trim()) {
      throw new UsageError(`用法：xagent ${sub} <任务内容>`);
    }
  }
  return { sub, args };
}
