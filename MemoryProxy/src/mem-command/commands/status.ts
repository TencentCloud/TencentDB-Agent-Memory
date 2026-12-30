import type { MemCommandContext, MemCommandResult } from "../types.js";
import { buildMemResponse } from "../response-builder.js";

function identifier(value: unknown, fallback = "未知"): string {
  return typeof value === "string" && /^[\w.:@-]{1,128}$/.test(value) ? value : fallback;
}

function flag(value?: boolean): string {
  return value === undefined ? "未知" : value ? "开启" : "关闭";
}

export function executeStatus(ctx: MemCommandContext): MemCommandResult {
  const { sessionInfo: session, assetCapabilities: flags } = ctx;
  // Never serialize the whole session: it can contain user_key.
  const available = !!ctx.userId && ctx.userId !== "anonymous" &&
    session.user_id === ctx.userId && (!session.space_id || session.space_id === ctx.spaceId) &&
    !!session.team_id && !!session.agent_id;
  const messageText = available ? [
    "## 当前会话（已初始化）",
    "",
    `- 客户端：${identifier(ctx.agentSource)}`,
    `- Team ID：${identifier(session.team_id)}`,
    `- Agent ID：${identifier(session.agent_id)}`,
    `- Task ID：${session.task_id ? identifier(session.task_id) : "未绑定"}`,
    "",
    "### 资产能力开关（含默认值，实际注入情况可能不同）",
    "",
    `- Memory：${flag(flags?.chat_memory)}`,
    `- Skill：${flag(flags?.skill)}`,
    `- Wiki：${flag(flags?.llm_wiki)}`,
    `- Code Graph：${flag(flags?.code_graph)}`,
  ].join("\n") : "无法确认当前会话绑定，请检查登录状态或重新初始化会话。";
  return {
    success: available,
    readOnly: true,
    messageText,
    response: buildMemResponse(messageText, {
      protocol: ctx.protocol, stream: ctx.stream, thinking: ctx.thinking,
      requestId: `mem-cmd-${Date.now()}`,
    }),
  };
}
