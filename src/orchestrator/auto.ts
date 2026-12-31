export type AutoRoute = {
  kind: "ask" | "review" | "council" | "team";
  mode: "readonly" | "write";
  reason: string;
};

/** Conservative local routing. No model call or permission change. */
export function routeAuto(prompt: string): AutoRoute {
  const prohibited = /别.{0,8}(?:修复|改动|删除|构建|执行|写入|更新|提交|开发)|停止|暂停|中止|终止|停下|停手|搁置|取消|不.{0,12}(?:修改|改动|写入|编辑|变更|更新|更改|提交|删除|重构)|只(?:做|需|要|审)|勿|不可|不得|严禁|禁止|不能(?:修改|重构|写入|编辑|更新|添加|改动)|不准|不应|先不|暂不|别.{0,6}(?:修改|写入|重构|更新|实现)|不(?:要|用|想|必|许|允许|需要|能直接|改|写|修|动)|无需|无须|避免|先别|别(?:直接)?(?:改|修|写|动|更|加|删|做)|只读/;
  const consult = /^(?:请|帮我|麻烦|先|帮忙|请帮我|\s)*(?:查看|阅读|查询|查阅|评估|看看|总结|分析|了解|浏览)|讨论|探讨|(?:先|仅|只)(?:做)?(?:分析|研究|评估|对比|比较|规划|设计|梳理)|仅|只(?:分析|看|说|讲|检查|解释|提供|给)|如何|怎么|为什么|解释|是否|能否|建议|[?？]|吗|么$/;
  const englishRead = /\b(summarize|summarise|read|evaluate|assess|show|list|stop|pause|halt|cancel|discuss|compare|analyze|analyse|explain|read[- ]?only|cannot|not|refrain|never|avoid|without|don['’]t|no (?:changes?|edits?|writes?)|only|explain|how|why|should|could|can)\b/i;
  const read = /审查|评审|审计|检查|\b(?:review|audit|diff|no|without|inspect|check)\b/i.test(prompt) || prohibited.test(prompt) || consult.test(prompt) || englishRead.test(prompt);
  const write = /修复|修一下|修改|改成|新增|添加|实现|重构|开发|编写|补齐|补上|更新|构建|搭建|\b(fix|implement|build|add|refactor|update|create|write)\b/i.test(prompt);
  if (!read && write) {
    if (/协作|并行|多模块|前后端|前端.*后端|后端.*前端|同时|并且|并补|以及|[，、;；].*(测试|文档|实现|修复|添加)|\b(team|parallel|and|frontend.*backend)\b/i.test(prompt))
      return { kind: "team", mode: "write", reason: "涉及多项开发工作" };
    return { kind: "ask", mode: "write", reason: "单项修改" };
  }
  if (/审查|评审|审计|代码检查|\b(review|audit|diff)\b/i.test(prompt))
    return { kind: "review", mode: "readonly", reason: "交叉审查" };
  if (/架构|选型|权衡|会诊|讨论|对比方案|\b(architecture|tradeoffs?|compare|discuss)\b/i.test(prompt))
    return { kind: "council", mode: "readonly", reason: "多方分析方案" };
  return { kind: "ask", mode: "readonly", reason: "咨询或意图不明确" };
}

export function describeRoute(route: AutoRoute): string {
  return "auto → " + route.kind + " · " + (route.mode === "write" ? "需要写入" : "只读") + " · " + route.reason;
}
