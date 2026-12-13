import type { TdaiClient } from "./client.js";
import type { TdaiIdentity, TdaiMessage } from "./types.js";
import {
  extractUserQueryText,
  extractUserQueryTextFromBlocks,
  hasClaudeCodeTurnNotification,
} from "../common/user-query-extractor.js";

/**
 * 从最后一条 user 消息中抽取「真正的用户提问」，写入 L0。
 *
 * 背景：CodeBuddy / Claude Code / DSH 等编码 agent 的 user 消息里除了真实问题，
 * 还塞了大量 harness 上下文（<additional_data>、current_time、<system_reminder>、
 * DSH 的 `Current runtime context.` 快照等）。如果把整条消息原样写进 L0，记忆
 * 会被这些噪声污染，而且每轮都不一样、检索价值极低。因此这里只保留真实提问。
 *
 * 抽取算法在 `common/user-query-extractor.ts` 内实现（tdai / mem-command /
 * codebuddy adapter 共用同一份，避免语义漂移）；本模块只负责"取最后一条
 * user message → 抽 query 文本 → 组装 TdaiMessage"这几步。
 */

// 保留 re-export，避免下游（含单测）import 路径变化引发一次性大改。
export { extractUserQueryText };

export function extractLatestUserMessage(messages: unknown[]): TdaiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role !== "user") continue;
    // 只取真实 user_query，避免把 harness 上下文写进 L0。按 block 传入：CC 会把
    // 续聊摘要和用户下一句合并在同一条消息里，join 后就分不开了。
    const blocks = extractContentBlocks(msg.content);
    const content = extractUserQueryTextFromBlocks(blocks);
    if (content.trim()) return { role: "user", content };
    // 只有 CC 通知 / 本地命令的一轮由 CC 发起，没有用户提问。再往前找会把上一轮的
    // 提问和这次的回复配成一对写进 L0。带 tool_result 的消息仍属于当前轮的工具
    // 循环，即使夹着通知也照常往前找。
    if (!hasToolResult(msg.content) && hasClaudeCodeTurnNotification(blocks)) return null;
  }
  return null;
}

export async function recordTdaiTurn(client: TdaiClient, identity: TdaiIdentity | null, userMessage: TdaiMessage | null, assistantContent: string | null | undefined): Promise<void> {
  if (!identity || !userMessage) return;
  const messages: TdaiMessage[] = [userMessage];
  if (assistantContent?.trim()) {
    messages.push({ role: "assistant", content: assistantContent });
  }
  await client.addConversation(identity, messages);
}

function extractContentBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== "object" || Array.isArray(part)) return "";
      const p = part as Record<string, unknown>;
      if (p.type !== "text" && p.type !== "input_text") return "";
      return typeof p.text === "string" ? p.text : "";
    }).filter(Boolean);
  }
  return [];
}

function hasToolResult(content: unknown): boolean {
  return Array.isArray(content) && content.some((part) =>
    !!part && typeof part === "object" && (part as Record<string, unknown>).type === "tool_result");
}
