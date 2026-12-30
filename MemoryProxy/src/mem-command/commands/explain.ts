import { lastSummary } from "../../injection/last-summary.js";
import { buildMemResponse } from "../response-builder.js";
import type { MemCommandContext, MemCommandResult } from "../types.js";

function report(ctx: MemCommandContext): string {
  const summary = lastSummary(ctx, ctx.sessionInfo);
  if (!summary) return "本进程近 10 分钟内没有当前会话的注入摘要。请先发送一条普通消息，再试 `mem:explain`。";
  const header = [
    "## 本进程最近一次注入摘要",
    "",
    `完成时间：${new Date(summary.completedAt).toISOString()}，耗时 ${summary.durationMs} ms`,
    "",
  ];
  if (summary.failed) return [...header, "注入流程失败，未生成完整结果。"].join("\n");
  if (!summary.hooks.length) return [...header, "本次没有执行注入器。"].join("\n");
  return [
    ...header,
    "| 注入器 | 执行结果 | 返回块数 | 耗时 (ms) |",
    "| --- | --- | ---: | ---: |",
    ...summary.hooks.map(h => `| ${h.id} | ${h.failed ? "失败" : "完成"} | ${h.blocks} | ${h.ms} |`),
    "",
    "块数统计注入器返回的上下文块，无法据此确定记忆条数或模型实际使用情况。",
  ].join("\n");
}

export function executeExplain(ctx: MemCommandContext): MemCommandResult {
  const messageText = report(ctx);
  return {
    success: true, readOnly: true, messageText,
    response: buildMemResponse(messageText, {
      protocol: ctx.protocol, stream: ctx.stream, thinking: ctx.thinking,
      requestId: `mem-cmd-${Date.now()}`,
    }),
  };
}
