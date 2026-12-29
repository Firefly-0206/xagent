import type { AgentId, RunTurnOptions, RunTurnResult, TurnUsage } from "../types.js";

export type TeamEvent =
  | { type: "start"; id: string; isolated: boolean; resumed: boolean; round: number }
  | { type: "plan"; tasks: { id: string; title: string; assignee: AgentId; dependsOn?: string[] }[] }
  | { type: "phase"; phase: "规划" | "验收" | "修复" | "集成" | "收尾"; agent?: AgentId; round?: number }
  | { type: "overlap"; count: number }
  | { type: "check"; command: string }
  | { type: "integration"; state: "试合并通过" | "检查通过" | "失败" | "无改动" | "中断" }
  | { type: "verdict"; blocked?: boolean; issues?: number }
  | { type: "step"; id: string; agent: AgentId; state: "阻塞" | "开发" | "修复" | "复用" | "完成" | "失败" | "中断" }
  | { type: "activity"; id?: string; label: string }
  | { type: "usage"; id?: string; usage?: TurnUsage };

/** Keep parallel turns distinct even when they use the same provider. Never forward raw thoughts. */
export async function observeTeamTurn(
  emit: ((event: TeamEvent) => void) | undefined,
  options: RunTurnOptions,
  run: (options: RunTurnOptions) => Promise<RunTurnResult>,
  id?: string
): Promise<RunTurnResult> {
  if (!emit) return run(options);
  let last = "";
  const result = await run({
    ...options,
    onEvent(event) {
      options.onEvent?.(event);
      const label = event.type === "thinking" ? "思考中"
        : event.type === "text" ? "生成回复"
        : event.type === "tool_call" ? event.toolName
        : event.type === "tool_result" ? (event.isError ? "工具报错" : "工具返回")
        : "";
      if (label && label !== last) {
        last = label;
        emit({ type: "activity", id, label });
      }
    },
  }).catch(error => {
    emit({ type:"usage", id });
    throw error;
  });
  if (!result.notDispatched) emit({ type: "usage", id, usage: result.usage });
  return result;
}
