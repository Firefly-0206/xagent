import {
  mergeReviewFindings,
  parseReviewReport,
  renderMergedReview,
  renderReviewReport,
  type ReviewReport,
} from "./review.js";
import { parseJsonLoose } from "../providers/structured.js";
import { AGENT_META, type AgentId, type ProviderAdapter, type RunTurnResult } from "../types.js";
import { withoutAnswerText, readBlocked } from "./turn-result.js";
import { headAndTail, type SharedBlackboard } from "./blackboard.js";
import type { OrchestratorCallbacks } from "./engine.js";
import type { TaskBudget } from "./budget.js";
import { prepareReview, historyText } from "./review-history.js";

export async function crossReview(ctx: {
  cwd:string; leadAgent:AgentId; providers:Record<AgentId,ProviderAdapter>; blackboard:SharedBlackboard;
  budget:TaskBudget; ready:()=>Promise<AgentId[]>;
}, scopeArg:string, callbacks?:OrchestratorCallbacks, signal?:AbortSignal): Promise<RunTurnResult[]> {
  const local = (text:string):RunTurnResult[] => {
    callbacks?.onSystemNote?.(text,"review");
    return [{agent:ctx.leadAgent,text,ok:true,thinking:"",durationMs:0,toolCalls:[],notDispatched:true}];
  };
  if (scopeArg==="--history") return local(historyText(ctx.cwd));
  const review=prepareReview(ctx.cwd,scopeArg.trim());
  if (review.empty) return local("范围内无变更，未调用模型。");
  const available = await ctx.ready();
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
        roleAngles[agent], review.context,
        "请按 CRITICAL / HIGH / MEDIUM / LOW 分级给出每个问题的文件、行号（不确定时为 null）、标题、原因与修复建议；没有发现问题时 findings 为空数组，并在 summary 中说明。",
        "若无法使用结构化输出，请只输出一个符合上述字段（summary、findings[severity,file,line,title,detail,suggestion]）的 ```json 代码块。",
      ].join("\n");

      return ctx.providers[agent]
        .runTurn({
          prompt: reviewPrompt,
          cwd: ctx.cwd,
          mode: "readonly",
          freshSession: true,
          outputSchema: review.outputSchema,
          signal,
          onEvent: withoutAnswerText(callbacks?.onStreamEvent),
        })
        .then((raw) => {
          if (readBlocked(raw)) {
            raw = { ...raw, ok: false, text: "", error: "审查操作被拒绝，无法确认审查范围。" };
          }
          const decoded = raw.ok ? raw.structured ?? parseJsonLoose(raw.text) : undefined;
          const report = review.complete(decoded) ? parseReviewReport(decoded) : undefined;
          if (raw.ok && !report && (review.context || decoded != null || raw.structured !== undefined || /^\s*\{|```json\b|"(?:summary|findings)"\s*:/i.test(raw.text))) {
            raw = { ...raw, ok: false, error: "审查结果不完整或存在冲突，无法确认结论。" };
          }
          // Show a readable report instead of the raw JSON answer.
          const res: RunTurnResult = {
            ...raw,
            text: report ? renderReviewReport(report) : raw.text,
            notStreamed: true,
          };
          callbacks?.onAgentResult?.(res, "review");
          return { res, report, decoded };
        });
    })
  );
  const results: RunTurnResult[] = reviews.map((r) => r.res);

  const succeeded = results.filter((r) => r.ok && r.text.trim().length > 0);
  const missing = results.filter(r => !succeeded.includes(r)).map(r => AGENT_META[r.agent].name);
  const warning = missing.length ? "未完成审查：" + missing.join("、") + "。以下结论仅基于成功返回的报告。\n\n" : "";
  if (warning) callbacks?.onSystemNote?.(warning.trim(), "review");
  const structuredReports = reviews.filter(
    (r): r is { res: RunTurnResult; report: ReviewReport; decoded: unknown } => r.res.ok && r.report !== undefined
  );

  if (!signal?.aborted && structuredReports.length===reviews.length) {
    const findings=mergeReviewFindings(structuredReports.map(r=>({agent:r.res.agent,report:r.report})));
    const note=review.save(findings,structuredReports.map(r=>r.decoded));
    callbacks?.onSystemNote?.(note,"review");
  } else if (review.context) callbacks?.onSystemNote?.("报告不完整，未更新增量基线。","review");

  if (succeeded.length === 1 && !signal?.aborted) {
    const only = succeeded[0];
    ctx.blackboard.recordTurn(only.agent, "[Review] " + scopeDesc, warning + only.text, { inNativeSession: false });
  }

  // Every reviewer answered in the schema: merge in code, no extra model call.
  if (succeeded.length >= 2 && structuredReports.length === succeeded.length && !signal?.aborted) {
    const reports = structuredReports.map((r) => ({ agent: r.res.agent, report: r.report }));
    const text = warning + renderMergedReview(mergeReviewFindings(reports), reports);
    const owner = succeeded.some(r => r.agent === ctx.leadAgent) ? ctx.leadAgent : succeeded[0].agent;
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
    ctx.blackboard.recordTurn(owner, `[Review] ${scopeDesc}`, text, { inNativeSession: false });
    callbacks?.onAgentResult?.(merged, "review-summary");
    results.push(merged);
    return results;
  }

  if (succeeded.length >= 2 && !signal?.aborted && (ctx.budget.strategy === "eco" || !ctx.budget.canStart())) {
    for (const r of succeeded) ctx.blackboard.recordTurn(r.agent, "[Review] " + scopeDesc, r.text, { inNativeSession:false });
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
    const synthesizer = succeeded.some(r => r.agent === ctx.leadAgent)
      ? ctx.leadAgent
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

    const merged = await ctx.providers[synthesizer].runTurn({
      prompt: mergePrompt,
      cwd: ctx.cwd,
      mode: "readonly",
      freshSession: true,
      signal,
      onEvent: callbacks?.onStreamEvent,
    });

    if (merged.ok && merged.text.trim().length > 0) {
      if (warning) merged.text = warning + merged.text;
      ctx.blackboard.recordTurn(
        synthesizer,
        `[Review] ${scopeDesc}`,
        merged.text,
        { inNativeSession: false }
      );
    } else {
      for (const r of succeeded) ctx.blackboard.recordTurn(r.agent, "[Review] " + scopeDesc,
        warning + r.text, { inNativeSession: false });
    }
    callbacks?.onAgentResult?.(merged, "review-summary");
    results.push(merged);
  }

  return results;
}
