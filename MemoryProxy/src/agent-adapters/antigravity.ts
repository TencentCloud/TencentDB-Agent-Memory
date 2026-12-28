/**
 * Antigravity (Google) 客户端适配器。
 *
 * 接入面（客户端暴露的企业自建 LLM Gateway 配置面）：
 *   - Antigravity App / CLI / SDK 的模型后端由同一个 Go language_server 提供；
 *   - 产品内置的企业自建 LLM Gateway 配置面是 AGY_LLM_GATEWAY_*，
 *     WIRE_PROTOCOL=openai 时走标准 OpenAI Chat Completions；
 *   - 模型清单由 AGY_LLM_GATEWAY_MODELS（Tier 1，上限 32）本地供给，
 *     未知家族 id 需别名成 gemini-/claude-/gpt- 前缀后由网关还原。
 *
 * 因此本 adapter 走 openai-chat runner，与 dsh / opencode 同族。它属于
 * 「header-only 客户端」：LS 不识别 proxy 伪造的 ask_followup_question /
 * ask_user_question tool_call，preset 失败时按 HEADER_ONLY_AGENTS bypass，
 * 不弹交互 form（见 session/preset.ts）。
 *
 * 两个适配点：
 *   - classifyRequest: 主请求恒 main；只对客户端显式声明辅助类别的请求头，
 *     或短请求里明确带 title/summarization 语义的 system 消息判 auxiliary。
 *     正式抓包 fixtures 落库前保持保守，避免误伤正常主请求。
 *   - extractUserText: 字符串 / content blocks 一律走 extractUserQueryText
 *     剥离 harness 上下文，供 mem 命令、L0 与 skill buffer 使用。
 *
 * 参考：agents/adapter-agent-development.md 的「阶段 2 代码改动 checklist」
 * 与「阶段 3 常见坑速查」坑 A / 坑 E。
 */
import { extractUserQueryText } from "../common/user-query-extractor.js";
import { auxFromHeaders, auxFromSystem } from "./aux-request.js";
import { defaultAdapter } from "./default.js";
import type { AgentAdapter } from "./types.js";

export const AGY_AUX_HEADERS = ["x-antigravity-request-kind", "x-agy-request-purpose"] as const;

export const antigravityAdapter: AgentAdapter = {
  agentKind: "antigravity",

  classifyRequest(body, _path?, headers?) {
    if (auxFromHeaders(headers, AGY_AUX_HEADERS)) return "auxiliary";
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
