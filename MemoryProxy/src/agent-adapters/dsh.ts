/**
 * deepseek-harness (dsh) 客户端适配器。
 *
 * 抓包实证(2026-08-14,mitmproxy 6 条真实包,详见
 * `docs/dsh-recon/2026-08-14-dsh-capture-analysis.md`):
 *
 *   - 协议:**标准 OpenAI Chat Completions**(`POST /chat/completions` + SSE),
 *     跟 codebuddy 同族;body/messages shape 100% 兼容(role:system/user/assistant/tool,
 *     tool_calls[] on assistant,单独 role=tool 消息带 tool_call_id)
 *   - 客户端指纹(强):`user-agent: deepseek-harness/*`(dsh attribution 不可关)
 *     + `x-deepseek-harness-user-id`(匿名 UUID 恒定) + `x-deepseek-harness-session-id`
 *     (session-<uuid>) + `x-deepseek-harness-compact:1`(仅 compaction 请求带)
 *   - session_id **只在 header**,body 不带 fallback 字段(跟 codex 的 client_metadata
 *     不同);proxy 侧 sid 提取 100% 依赖 header
 *   - assistant 回带 `reasoning_content`(dsh 特色,仅 tool_calls 轮回带),
 *     proxy 透传即可,不影响 messages parser
 *
 * # 三类请求的区分(main / title / compaction)
 *
 * dsh 主对话 / compaction / session-title 全部共用同一 `x-deepseek-harness-session-id`,
 * **仅 compaction 有独立 header**(compact:1),title 没有 —— 靠 body 特征区分:
 *
 * | 类别 | header 信号 | body 特征 |
 * |---|---|---|
 * | compaction | `x-deepseek-harness-compact: 1` | — |
 * | title-gen | 无 | tools 缺 + thinking.disabled + system 以 "Create a concise title..." 开头 |
 * | main | 无 | 其它 |
 *
 * classifyRequest 优先级:**compact header > title body-shape > main**;
 * title 判据必须**三合一都满足**才当 aux(单一特征易误判)。
 *
 * # 两个适配点
 *   - `classifyRequest`: 三重信号判(compact / title / main)
 *   - `extractUserText`: content 是 str 直接返回(dsh messages.content 从不用 blocks)
 *
 * # 不同于 CB 的地方
 *   - dsh 主对话在 body.messages 里塞 4 条 role=user:真实用户输入 +
 *     `<system-reminder>` 工作区指令 + `runtime context` 快照 + `<available_skills>` 列表
 *     —— proxy 侧提取最后一条 user 的 str content 时,取"从后往前第一条"就够;
 *     实际用户输入通常在 messages[1](第一条 user)
 *   - dsh 用户输入本身**不带 CB/workbuddy 那种 `<user_query>` wrapper**,直接透传
 */

import type { AgentAdapter, RequestKind } from "./types.js";
import { extractLastUserText } from "../common/user-text-extractor.js";

// ── Title-gen body-shape detection ───────────────────────────────────────────

/**
 * dsh session-title-llm 请求的 system prompt 固定前缀。
 * 来源:`packages/session/session-title-llm/src/index.ts:252-260` +
 * 抓包 `fixtures/121918-*-9d056d.req.json` 实证。
 *
 * dsh 侧 prompt 完整开头:
 *   "Create a concise title for an AI coding-assistant session from the supplied human messages."
 *
 * 只取前缀做匹配,避免上游 prompt 微调(punctuation / 换行)后判据失效。
 */
const DSH_TITLE_SYSTEM_PROMPT_PREFIX =
  "Create a concise title for an AI coding-assistant session";

/**
 * `max_tokens` 不再是 title-gen 判据(2026-11-30 移除)。
 *
 * 旧实现要求 `max_tokens <= 128`,依据是 2026-08-14 抓包看到的 64。但那是
 * dsh 发布配置里的值,不是协议常量;上游在 23 小时内连调两次:
 *
 *   - 2026-10-05 `fabd805` 64 → 256:推理无法关闭的模型会把输出花在思考上
 *     (HFAI 网关上 GPT-6 Sol / Astra 生成五个词的标题用掉 87 / 121 tokens),
 *     Sol 多数首轮直接撞 max-tokens。
 *   - 2026-10-06 `3562e14` 256 → 4096:256 会截断标题,实测最差 153 个输出
 *     token,取 4096 作为约 25 倍的失控天花板。
 *
 * `packages/bundle/base/cordis.patch.yml` 自己也注明这是 "runaway ceiling,
 * not a length target";实验版 session-titles bundle 设 64,用户的 profile
 * 还能覆盖成任意值。用它当身份判据等于绑定一个会漂的配置项:4096 的请求
 * 落回 main 之后,标题请求被当成一次真实对话写进 L0(一问一答两条记录)。
 *
 * 现在只用三条结构性信号(见 isDshTitleGen);测试把 64 / 256 / 4096 / 8192
 * 四个上游取值都钉成 auxiliary,防止有人再把数值判据加回来。
 */

/**
 * 判定 dsh 请求是否为 title-gen(三条结构性 body 特征)。
 *
 * 全部条件必须满足才当 aux。任一条不满足即返 false(避免误判 main)。
 * 不看 `max_tokens`:那是发布配置,会随上游调参(64 → 256 → 4096),
 * 详见上方注释。
 */
function isDshTitleGen(body: Record<string, unknown>): boolean {
  // 条件 1: tools 缺失或空数组(主对话恒 25+ 个)
  const tools = body.tools;
  const hasTools = Array.isArray(tools) && tools.length > 0;
  if (hasTools) return false;

  // 条件 2: thinking.type === "disabled"
  const thinking = body.thinking as { type?: string } | undefined;
  if (thinking?.type !== "disabled") return false;

  // 条件 3: 首条 system 消息 content 以 title prompt 前缀开头
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const first = messages[0] as { role?: string; content?: unknown } | undefined;
  if (!first || first.role !== "system" || typeof first.content !== "string") return false;
  if (!first.content.startsWith(DSH_TITLE_SYSTEM_PROMPT_PREFIX)) return false;

  return true;
}

// ── User text extraction ─────────────────────────────────────────────────────

/**
 * dsh 两种协议下 user content 的形态:
 *   - v0.1.x(OpenAI Chat): `content: string`
 *   - v0.2+ (Anthropic Messages): `content: [{type:"text", text:"..."}, ...]`
 *
 * 复用 `extractLastUserText`(和 CC 同款):string 直接返回;array 从后往前扫第一个
 * `type==="text"` block —— 兼具老 dsh string 姿势和新 dsh anthropic block 姿势,
 * 并顺带跳过 `<system-reminder>` 元数据只取最后一段真实用户话(dsh v0.2 Web UI
 * 会像 CC 一样在 user content 里塞多段环境元数据 block)。
 */
function extractDshUserText(content: unknown): string | null {
  return extractLastUserText(content);
}

// ── Adapter export ───────────────────────────────────────────────────────────

export const dshAdapter: AgentAdapter = {
  agentKind: "dsh",

  classifyRequest(
    body: Record<string, unknown>,
    _path?: string,
    headers?: Record<string, string>,
  ): RequestKind {
    // 信号 1(最强): compact header —— dsh source 硬编码在
    // `packages/llm/llm-deepseek/src/adapter.ts:290-293`,只在
    // `purpose:'compaction'` 时才塞,无歧义
    if (headers?.["x-deepseek-harness-compact"] === "1") return "auxiliary";

    // 信号 2: title-gen body 特征三合一(见 isDshTitleGen)
    if (isDshTitleGen(body)) return "auxiliary";

    // 其它一律 main
    return "main";
  },

  extractUserText(content: unknown): string | null {
    return extractDshUserText(content);
  },
};
