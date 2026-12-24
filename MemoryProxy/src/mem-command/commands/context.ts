/**
 * mem:context — 查看本会话实际注入了哪些资产、各占多少上下文
 *
 * 只读：不访问 kernel、不触发 prewarm、不写缓存。数据取自注入管线读的同一份
 * hook 缓存（见 injection/index.ts 的 inspectSessionInjection）。
 *
 * 缓存 miss ≠ 未注入：管线 miss 时会 execute() 实时生成并照常注入。这里不代跑
 * execute()（会访问 kernel），只标明"实时生成 / 无法确认"，且不计入合计。
 *
 * 只输出元信息（数量 / 知识库名称 / 体积），不回显记忆正文：回复会留在客户端
 * 对话历史里随后续请求重复发送，回显正文等于把同一份内容再付一次 token。
 * 同理结果标记 skipCapture，避免"关于记忆的报告"又被抽取成记忆。
 */

import type { MemCommandContext, MemCommandResult } from "../types.js";
import type { ContextBlock } from "../../injection/types.js";
import { buildMemResponse } from "../response-builder.js";
import { inspectSessionInjection, type InspectedHook } from "../../injection/index.js";

const HOOK_LABELS: Record<string, string> = {
  "skill-injector": "Skill 目录",
  "skill-tools-injector": "Skill 工具说明",
  "tdai-profile-memory-injector": "L2 / L3 记忆",
  "tdai-memory-tools-injector": "记忆工具说明",
  "knowledge-tools-injector": "Knowledge（Wiki / CodeGraph）",
};

const MAX_NAMES = 5;
const MAX_NAME_CHARS = 40;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

/** 粗估 token：CJK 每字约 1，其余每 4 字符约 1。仅用于比较量级，不等于计费值。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/** 资产名由用户填写，放进 markdown 表格前去掉会破坏结构的字符。 */
function safeName(raw: string): string {
  const name = raw
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[\s|`<>[\]\\]+/g, " ")
    .trim();
  const chars = [...name];
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS).join("")}…` : name;
}

function countOf(block: ContextBlock | undefined, key: string): number {
  const v = block?.metadata?.[key];
  return typeof v === "number" && v > 0 ? v : 0;
}

/** 从 block 的 metadata / 结构化标签里提炼一句话说明；认不出时返回 "—"。 */
function describe(hookId: string, blocks: ContextBlock[], text: string): string {
  const parts: string[] = [];
  if (hookId === "skill-injector") {
    const n = countOf(blocks[0], "skillCount");
    if (n) parts.push(`${n} 个 Skill`);
  } else if (hookId === "tdai-profile-memory-injector") {
    const l3 = countOf(blocks[0], "l3Count");
    const l2 = countOf(blocks[0], "l2IndexCount");
    if (l3) parts.push(`${l3} 份 L3 画像`);
    if (l2) parts.push(`${l2} 条 L2 场景索引`);
  } else if (hookId === "knowledge-tools-injector") {
    const names = [...text.matchAll(/^<knowledge type="[^"]*" id="[^"]*"\s+url="[^"]*"\s+name="([^"]*)"/gm)]
      .map((m) => safeName(m[1]));
    if (names.length) {
      const more = names.length > MAX_NAMES ? ` 等 ${names.length} 个` : "";
      parts.push(names.slice(0, MAX_NAMES).join("、") + more);
    }
  }
  return parts.join("，") || "—";
}

const fmt = (n: number): string => n.toLocaleString("en-US");
const labelOf = (hookId: string): string => HOOK_LABELS[hookId] ?? hookId;

export interface ContextReceiptRow {
  hookId: string;
  detail: string;
  chars: number;
  tokens: number;
}

export function buildContextReceipt(hooks: InspectedHook[]): {
  text: string;
  rows: ContextReceiptRow[];
  missing: string[];
} {
  const rows: ContextReceiptRow[] = [];
  const missing: string[] = [];

  for (const { hookId, blocks } of hooks) {
    if (blocks === null) {
      missing.push(hookId);
      continue;
    }
    const text = blocks.filter((b) => b.type === "text").map((b) => b.content).join("\n");
    if (!text) continue; // 命中空缓存：管线直接采用，确定没有注入
    rows.push({
      hookId,
      detail: describe(hookId, blocks, text),
      chars: [...text].length,
      tokens: estimateTokens(text),
    });
  }
  rows.sort((a, b) => b.tokens - a.tokens);

  const lines: string[] = ["## 本会话注入的资产", ""];
  if (hooks.length === 0) {
    lines.push("当前 Proxy 没有启用按会话注入的资产。");
    return { text: lines.join("\n"), rows, missing };
  }

  if (rows.length === 0 && missing.length === 0) {
    lines.push("本会话没有注入任何按会话缓存的资产。");
    return { text: lines.join("\n"), rows, missing };
  }
  if (rows.length === 0) {
    lines.push("暂时没有可统计的缓存，**不代表没有注入**。会话刚绑定时属正常现象：先发送一条普通消息，再执行 `mem:context`；若仍为空，可能是没有绑定资产，或缓存不可用。", "");
  } else {
    const totalTokens = rows.reduce((s, r) => s + r.tokens, 0);
    const totalChars = rows.reduce((s, r) => s + r.chars, 0);
    lines.push("| 资产 | 内容 | 字符 | 估算 token | 占比 |", "|------|------|-----:|-----:|-----:|");
    for (const r of rows) {
      const share = Math.round((r.tokens / totalTokens) * 100);
      lines.push(`| ${labelOf(r.hookId)} | ${r.detail} | ${fmt(r.chars)} | ≈ ${fmt(r.tokens)} | ${share}% |`);
    }
    for (const hookId of missing) {
      lines.push(`| ${labelOf(hookId)} | 实时生成 / 无法确认 | 未知 | 未知 | — |`);
    }
    lines.push(`| **${missing.length > 0 ? "已缓存部分合计" : "合计"}** | | ${fmt(totalChars)} | **≈ ${fmt(totalTokens)}** | |`, "");
  }
  if (missing.length > 0) {
    lines.push(
      `ℹ️ 无法确认：${missing.map(labelOf).join("、")}。没有缓存时，Proxy 会在请求中实时生成并注入（若有绑定的资产），因此实际占用可能高于上面的统计。`,
      "",
    );
  }
  lines.push(
    "> 注入的内容会加入本会话的每次主对话请求。token 为粗略估算，不等于计费值。",
    "> 资产有变更时用 `mem:sync` 刷新。",
  );
  return { text: lines.join("\n"), rows, missing };
}

export async function executeContext(ctx: MemCommandContext): Promise<MemCommandResult> {
  const requestId = `mem-cmd-${Date.now()}`;
  const respond = (text: string): Response =>
    buildMemResponse(text, { protocol: ctx.protocol, stream: ctx.stream, requestId, thinking: ctx.thinking });

  const sessionId = ctx.sessionInfo?.session_id;
  if (typeof sessionId !== "string" || !sessionId) {
    const messageText = "⚠️ 当前会话未绑定团队资产，没有可查看的注入内容。请先用 `mem:session-reset` 选择 Team/Agent 后再试。";
    return { success: false, messageText, skipCapture: true, response: respond(messageText) };
  }

  const hooks = await inspectSessionInjection(ctx.config, {
    spaceId: ctx.spaceId,
    userId: ctx.userId,
    agentSource: ctx.agentSource,
    sessionId,
  });
  const { text, rows, missing } = buildContextReceipt(hooks);
  return {
    success: true,
    messageText: text,
    skipCapture: true,
    data: { rows, missing },
    response: respond(text),
  };
}
