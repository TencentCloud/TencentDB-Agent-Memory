/**
 * Zcode 客户端适配器。
 *
 * Zcode 走标准 OpenAI Chat Completions（POST /v1/chat/completions），
 * body/messages shape 与 codebuddy / opencode 同族；内容形态按通用约定处理。
 *
 * 当前无抓包实证，保守策略：不引入 aux 分类（恒 "main"），
 * 用户输入走与 codebuddy/opencode 相同的 extractUserQueryText —— 对裸字符串
 * 原样返回，对未来可能出现的 wrapper 也能剥离，零回归。
 *
 * Zcode 是 header-only 客户端（body.tools 无 ask_followup_question）：
 * session-init 不弹表，身份靠 x-team-id / x-agent-id / x-task-id 请求头预选。
 * 见 session/preset.ts HEADER_ONLY_AGENTS 与 pipeline/strategies/agent/zcode.ts。
 *
 * 会话标识沿用通用 header fallback（x-conversation-id / x-session-id 等），
 * 待抓包确认专用 header 后再补 session-key fallback。
 *
 * 两个适配点：
 *   - classifyRequest: 恒 "main"（无已知 aux 特征）
 *   - extractUserText: 字符串或文本块数组 → 合并后剥离非用户上下文
 */

import { extractUserQueryText } from "../common/user-query-extractor.js";
import { defaultAdapter } from "./default.js";
import type { AgentAdapter } from "./types.js";

export const zcodeAdapter: AgentAdapter = {
  agentKind: "zcode",

  classifyRequest() {
    return "main";
  },

  extractUserText(content) {
    const raw = typeof content === "string" ? content : defaultAdapter.extractUserText(content);
    if (!raw) return null;
    const extracted = extractUserQueryText(raw);
    return extracted.length > 0 ? extracted : null;
  },
};
