/**
 * Cursor (localMode 自建网关通道) 客户端适配器。
 *
 * 接入面（实测自 llm-gateway-injection / cursor-gateway-maintenance）：
 *   - Cursor 原生 Agent 面板在 localMode 通道下走客户端直连，
 *     由 CURSOR_LOCAL_AGENT_BASE_URL 指向 OpenAI 兼容网关的 /v1；
 *   - 模型清单由网关 GET /v1/models 供给，wire 是标准 OpenAI Chat Completions；
 *   - Settings 里的 "Override OpenAI Base URL" 走服务端代发，与本通道无关。
 *
 * 与 Antigravity 同属 header-only 客户端：没有可响应 proxy 伪造 form tool_call
 * 的 UI，身份由 x-team-id / x-agent-id / x-task-id 预选，失败走 bypass
 * （HEADER_ONLY_AGENTS，见 session/preset.ts）。
 *
 * 两个适配点：
 *   - classifyRequest: 主请求恒 main；只按显式辅助请求头 / 短请求的
 *     title/summarization system marker 判 auxiliary（抓包特化前保守）。
 *   - extractUserText: 字符串 / content blocks → extractUserQueryText。
 *
 * 参考：agents/adapter-agent-development.md 的 7.2 两适配点 + 坑 A/D。
 */
import { extractUserQueryText } from "../common/user-query-extractor.js";
import { defaultAdapter } from "./default.js";
import type { AgentAdapter } from "./types.js";
import { auxFromHeaders, auxFromSystem } from "./antigravity.js";

export const CURSOR_AUX_HEADERS = ["x-cursor-request-purpose", "x-cursor-request-kind"] as const;

export const cursorAdapter: AgentAdapter = {
  agentKind: "cursor",

  classifyRequest(body, _path?, headers?) {
    if (auxFromHeaders(headers, CURSOR_AUX_HEADERS)) return "auxiliary";
    const messages = Array.isArray(body.messages) ? body.messages : [];
    return auxFromSystem(messages) ? "auxiliary" : "main";
  },

  extractUserText(content) {
    const raw = typeof content === "string" ? content : defaultAdapter.extractUserText(content);
    if (!raw) return null;
    const extracted = extractUserQueryText(raw);
    return extracted.length > 0 ? extracted : null;
  },
};
