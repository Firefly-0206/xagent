import type { RunTurnResult, StreamEvent } from "../types.js";
import { firstLine } from "../providers/tool-summary.js";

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

/**
 * For runs that answer in a JSON schema: pass progress (tools, thinking, errors) through but not
 * the answer text, which is raw JSON. The caller shows a rendered version via onAgentResult.
 */
export function withoutAnswerText(
  onEvent?: (event: StreamEvent) => void
): ((event: StreamEvent) => void) | undefined {
  return onEvent && ((event) => {
    if (event.type !== "text") onEvent(event);
  });
}

export function readBlocked(result: RunTurnResult, allowWeb = true): boolean {
  const previous = result.priorPermissionDenials?.length ?? 0;
  return !!result.permissionDenials?.some(({ toolName }, index) =>
    !(allowWeb && /^(WebSearch|WebFetch)$/i.test(toolName)) &&
    (index >= previous || !/^(Bash|PowerShell|run_command|command)$/i.test(toolName)));
}
