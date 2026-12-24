import type { AgentContext, AnchorTarget, CacheStrategy, ContextBlock, InjectionHook, HookPriority, PrewarmInput } from "../types.js";
import { HOOK_PRIORITY } from "../types.js";
import { TdaiClient } from "../../tdai/client.js";
import type { TdaiMemoryConfig } from "../../tdai/types.js";
import { getTdaiIdentity } from "../../tdai/identity.js";
import type { CoreSkillConfig } from "../../types.js";
import { getMetadataClient } from "../../meta/client.js";
import { resolveFixedAssetCtxs, type FixedAssetCtx } from "./tdai-fixed-asset.js";

/**
 * L2/L3 注入（按 openclaw / hermes 官方做法重构）：
 *   - L3 (persona) → 注入完整内容（稳定且通常较短，作为长期画像）
 *   - L2 (scenarios) → **只注入 Scene Navigation 索引（路径列表 + summary）**，
 *     不预读全文。LLM 需要细节时主动调 `tdai_read_scene` 工具按 path 拉取。
 *   - 同时附 memory-tools-guide 文案，告诉 LLM 怎么用工具 + 调用上限。
 *
 * 这样可以：
 *   1. 大幅降低首轮 token 消耗（L2 全文经常上千 chars × N 个）
 *   2. 让 LLM 按需取文，而不是被无关的场景污染上下文
 *
 * 跨 agent："自有 + 借入"按 agent 分段；每段下面 L3 + Scene 索引并列。
 *
 * 控制面不可达时降级：仅注入当前 agent 的 L3 + Scene 索引。
 */
export class TdaiProfileMemoryInjector implements InjectionHook {
  id = "tdai-profile-memory-injector";
  point = "system.suffix" as const;
  anchor: AnchorTarget = { slot: "memory", relation: "inside_append" };
  priority: HookPriority = HOOK_PRIORITY.MEMORY + 10;
  description = "Inject TDAI L3 (persona) + L2 scene index (path-only, agent reads via tool)";
  /** L2/L3 profile snapshot is injected once after session registration, like skill listing. */
  cacheStrategy: CacheStrategy = "session_init";

  /**
   * @param baseConfig  starter TdaiClient config; per-request `serviceId` will
   *   be overridden with `session.space_id` in `renderBlocksForContext`. This
   *   config's `serviceId` acts as a fallback when no `space_id` is present.
   * @param coreSkillCfg  kernel gateway config for MetadataClient (fixed-asset
   *   agent resolution).
   */
  constructor(
    private baseConfig: TdaiMemoryConfig,
    private coreSkillCfg: Pick<CoreSkillConfig, "endpoint" | "serviceToken" | "serviceId" | "timeoutMs"> | null = null,
  ) {}

  async execute(ctx: AgentContext): Promise<ContextBlock[]> {
    const caps = ctx.metadata.custom?.assetCapabilities as { chat_memory?: boolean } | undefined;
    if (caps?.chat_memory === false) return [];
    return this.renderBlocksForContext(ctx);
  }

  async prewarm(input: PrewarmInput): Promise<ContextBlock[]> {
    if (input.assetCapabilities?.chat_memory === false) return [];
    return this.renderBlocksForContext(createPrewarmAgentContext(input));
  }

  private async renderBlocksForContext(ctx: AgentContext): Promise<ContextBlock[]> {
    const identity = getTdaiIdentity(ctx.metadata.custom);
    if (!identity) return [];

    const session = (ctx.metadata.custom as any)?.session as { user_key?: string; space_id?: string } | undefined;
    const userKey = session?.user_key;
    // spaceId 来自 session 注册时保存的 URL path 中的 `/proxy/<spaceId>/...`；
    // 用作内核的 `x-tdai-service-id` 头做租户路由。空字符串会被内核拒绝（invalid_user_key）
    // —— caller 已在 session-init 阶段做 bypass 处理。
    const spaceId = session?.space_id ?? "";
    const mc = this.coreSkillCfg && userKey
      ? getMetadataClient(this.coreSkillCfg, spaceId, userKey)
      : null;
    const ctxs = await resolveFixedAssetCtxs(ctx, identity, mc);

    // Build a per-request TdaiClient with the correct tenant. Falls back to
    // baseConfig.serviceId (config value) when spaceId is empty.
    const client = new TdaiClient({
      ...this.baseConfig,
      serviceId: spaceId || this.baseConfig.serviceId,
    });

    // 对每个 agent 独立拉 L3 + L2 索引（不读 L2 全文）
    const groups = await Promise.all(ctxs.map((c) => loadAgentProfile(client, c)));

    // 全部为空 → 仍注入 tools-guide（LLM 可主动 search L1 / 读 L2）
    const hasAnything = groups.some((g) => g.l3 || g.l2Entries.length > 0);
    if (!hasAnything) {
      return [{
        type: "text",
        content: MEMORY_TOOLS_GUIDE,
        metadata: { source: this.id, agentCount: 0, l3Count: 0, l2Count: 0, mode: "tools-only" },
      }];
    }

    const lines: string[] = [
      "<tdai_profile_memory>",
      "以下是 TDAI 为当前 agent 维护的长期工作记忆（自有 + 借入分段；L2 仅给索引，按需用工具读全文）：",
    ];

    let l2TotalCount = 0;
    let l3Count = 0;
    for (const g of groups) {
      if (!g.l3 && g.l2Entries.length === 0) continue;
      const tag = g.ctx.isSelf ? "self" : "imported_from";
      lines.push(
        `<agent name=${JSON.stringify(g.ctx.agentName)} role=${JSON.stringify(tag)} agent_id=${JSON.stringify(g.ctx.agentId)}>`,
      );
      if (g.l3?.content) {
        l3Count++;
        lines.push("<l3_core_memory>", capProfileText(g.l3.content, PERSONA_MAX_CODE_POINTS), "</l3_core_memory>");
      }
      if (g.l2Entries.length > 0) {
        lines.push("<l2_scene_index>");
        for (const e of g.l2Entries) {
          l2TotalCount++;
          // 索引行：路径 + summary（如果有）；正文用 tool 拉
          const summary = e.summary ? capSceneSummary(e.summary, SCENE_SUMMARY_MAX_CODE_POINTS) : "";
          if (summary) {
            lines.push(`- \`${e.path}\` — ${summary}`);
          } else {
            lines.push(`- \`${e.path}\``);
          }
        }
        lines.push("</l2_scene_index>");
      }
      lines.push("</agent>");
    }

    lines.push("</tdai_profile_memory>");
    // 紧跟一段 memory-tools-guide，告诉 LLM 三个工具的用法 + 调用上限
    lines.push("");
    lines.push(MEMORY_TOOLS_GUIDE);

    return [
      {
        type: "text",
        content: lines.join("\n"),
        metadata: {
          source: this.id,
          agentCount: groups.length,
          l3Count,
          l2IndexCount: l2TotalCount,
          mode: "index+tools",
        },
      },
    ];
  }
}

function createPrewarmAgentContext(input: PrewarmInput): AgentContext {
  return {
    messages: [],
    tools: [],
    requestParams: {},
    metadata: {
      protocol: "anthropic",
      traceId: `prewarm:${input.keyId}`,
      keyId: input.keyId,
      modelId: "prewarm",
      stream: false,
      agentSource: "session-init",
      custom: { session: input.sessionInfo },
    },
  };
}

/** 记忆使用指南：L0/L1 按需用工具检索（不再自动召回），L3 直注、L2 索引直注。 */
export const MEMORY_TOOLS_GUIDE = `<memory-tools-guide>
## ⚠️ 重要：这不是文档，这是你的可用能力

以下 \`<tdai_memory_tools>\` 中列出的 tdai_memory_search / tdai_conversation_search
等，是**你可以主动调用的能力**（不是仅供参考的文档）。它们通过 **Bash + curl**
使用（见上方 \`<tdai_memory_tools>\` 段里的完整调用说明与 URL）。

**禁止**回答类似"我没有这个工具 / 需要 MCP / 需要斜杠命令"。
**正确做法**：判定需要查记忆时，直接在 Bash 里执行 curl，proxy 会自动注入身份与鉴权。

## 记忆使用规则（遇到以下场景必须先查再答）

L3（persona 长期画像）与 L2 场景索引已直接注入 system。L0/L1 需要用工具主动检索。
已注入的 L2 内容与当前任务相关但信息不足时，按场景索引中的 path 用 \`tdai_read_scene\` 读取对应正文；内容已足够时无需再读。

### 必须先查记忆再回答的场景（命中任一条即触发工具调用）

1. **用户提及历史/过去/之前**：如 "我之前说过 / 我告诉过你 / 上次 / 你还记不记得 / 我们聊过 / 之前那个"
   → 用 \`tdai_conversation_search\`（L0 原文找具体消息）
2. **用户涉及自己身份/偏好/习惯**：如 "我叫什么 / 我的名字 / 我喜欢 / 我的团队 / 我常用 / 我不喜欢 / 我不允许"
   → 用 \`tdai_memory_search\`（L1 原子记忆查偏好/规则）
3. **用户要求你回忆/找**：如 "回忆一下 / 想起 / 找出 / 有没有关于 X 的记录 / 查我们之前"
   → 直接触发工具，不要凭空回答
4. **答案强依赖历史事实**：如 "那个 bug 我们怎么修的 / 上次方案是啥 / 我们的约定是什么"
   → 关键词化后 \`tdai_memory_search\`

**典型流程**（用户："我叫什么"）：
\`\`\`bash
# Step 1: 先查
curl -sfk -X POST <bridge>/atomic/search \\
  -H 'Content-Type: application/json' -H 'x-conversation-id: <sid>' \\
  -d '{"query": "用户姓名 name 身份", "limit": 5}'
# Step 2: 从 items[].content 里提取答案后回复
# 若为空: 明确告诉用户 "我在记忆里没找到，你叫什么？" —— 不要装作知道
\`\`\`

### 不需要查的场景

- 不依赖历史信息或过往经验、仅凭当前输入即可完成的请求；不能仅凭任务类型判断是否需要检索
- 当前会话上下文（同轮消息）里已能回答
- 已经在 \`<l3_core_memory>\` 段落里直接看到答案

### ⚠️ 调用约束

- 每轮 \`tdai_memory_search\` + \`tdai_conversation_search\` **合计 ≤ 3 次**（\`tdai_read_scene\` / \`tdai_scenario_ls\` / \`tdai_atomic_query\` 不计入）
- 检索无果时**明确说明**"我在记忆里没找到 X"，不要幻想
- 同一 L2 path 不要重复读
</memory-tools-guide>`;

interface AgentProfileBundle {
  ctx: FixedAssetCtx;
  l3: { content: string } | null;
  /** L2 索引：仅 path + 可选 summary，**不**读全文。 */
  l2Entries: Array<{ path: string; summary?: string }>;
}

async function loadAgentProfile(client: TdaiClient, c: FixedAssetCtx): Promise<AgentProfileBundle> {
  const tdaiCtx = { teamId: c.teamId, userId: c.userId, agentId: c.agentId, agentName: c.agentName };
  const [l3, l2Entries] = await Promise.all([client.readL3ForCtx(tdaiCtx), client.listL2ForCtx(tdaiCtx)]);
  // L3(persona) 可能在尾部内嵌一份「Scene Navigation」场景索引（plugin 侧 read 会带导航段）。
  // 我们已经单独注入 <l2_scene_index>，必须剥掉 persona 尾部这份，避免 L2 索引重复注入。
  const l3Stripped = l3 ? stripSceneNavigation(l3.content) : "";
  return {
    ctx: c,
    l3: l3Stripped.trim() ? { content: l3Stripped } : null,
    l2Entries: (l2Entries ?? []).map((e) => ({ path: e.path, summary: e.summary })),
  };
}

/**
 * 剥离 persona 尾部的「Scene Navigation (Scene Index)」段。
 * 同时兼容 LF/CRLF、可选前置 `---` 分隔行与可选 `(Scene Index)` 后缀，不误伤正文内引用。
 */
export function stripSceneNavigation(personaContent: string): string {
  const match = SCENE_NAV_BLOCK_RE.exec(personaContent);
  if (!match) return personaContent;
  return personaContent.slice(0, match.index).trimEnd();
}

const PERSONA_MAX_CODE_POINTS = 2000;
const SCENE_SUMMARY_MAX_CODE_POINTS = 200;
const ELLIPSIS = "…";
const MIN_BOUNDARY_RATIO = 0.75;
const CJK_SENTENCE_END = new Set(["。", "！", "？", "；"]);
const ASCII_SENTENCE_END = new Set([".", "!", "?", ";"]);
const CJK_CLAUSE_SEP = new Set(["，", "、", "："]);
const BARE_HEADING_LINE_RE = /^\s*#{1,6}\s+\S[^\r\n]*$/;
const SCENE_NAV_BLOCK_RE =
  /(?:^|\r?\n)(?:[ \t]*-{3,}[ \t]*\r?\n)?## 🗺️ Scene Navigation(?:\s*\(Scene Index\))?[ \t]*(?:\r?\n|$)/;

export function capProfileText(text: string, maxCodePoints: number = PERSONA_MAX_CODE_POINTS): string {
  if (maxCodePoints <= 0 || text.length === 0) {
    return maxCodePoints <= 0 ? "" : text;
  }
  const cps = Array.from(text);
  if (cps.length <= maxCodePoints) return text;
  if (maxCodePoints === 1) return ELLIPSIS;

  const budget = maxCodePoints - 1;
  let candidate = cps.slice(0, budget).join("");
  const incompleteEntity = /&(?:#[0-9]{0,8}|#x[0-9a-fA-F]{0,8}|[a-zA-Z]{0,12})$/;
  const entityMatch = incompleteEntity.exec(candidate);
  if (entityMatch) {
    candidate = candidate.slice(0, entityMatch.index);
  }
  const incompleteEscapedTag = /&lt;\/?[a-zA-Z0-9_-]{0,64}$/;
  const tagMatch = incompleteEscapedTag.exec(candidate);
  if (tagMatch) {
    candidate = candidate.slice(0, tagMatch.index);
  }

  const candCps = Array.from(candidate);
  if (candCps.length === 0) return ELLIPSIS;

  const minCut = Math.max(1, Math.floor(budget * MIN_BOUNDARY_RATIO));
  const snapped = snapToNaturalBoundary(candidate, candCps, minCut);
  const trimmed = snapped.replace(/\s+$/u, "");
  return trimmed ? `${trimmed}${ELLIPSIS}` : ELLIPSIS;
}

export function capSceneSummary(
  summary: string,
  maxCodePoints: number = SCENE_SUMMARY_MAX_CODE_POINTS,
): string {
  if (!summary || maxCodePoints <= 0) return "";
  if (!/[\r\n\t\u2028\u2029]/.test(summary) && Array.from(summary).length <= maxCodePoints) {
    return summary;
  }
  const singleLine = summary
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return capProfileText(singleLine, maxCodePoints);
}

function hasTrailingBareHeading(text: string): boolean {
  const trimmedRight = text.replace(/\s+$/u, "");
  if (!trimmedRight) return false;
  const lastNl = trimmedRight.lastIndexOf("\n");
  return BARE_HEADING_LINE_RE.test(trimmedRight.slice(lastNl + 1));
}

function snapToNaturalBoundary(
  candidate: string,
  candCps: string[],
  minCutCp: number,
): string {
  if (candCps.length <= minCutCp) return candidate;

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    if (candCps[i] === "\n") {
      const prevIdx = candCps[i - 1] === "\r" ? i - 2 : i - 1;
      if (prevIdx >= minCutCp && candCps[prevIdx] === "\n") {
        const cutAt = prevIdx > 0 && candCps[prevIdx - 1] === "\r" ? prevIdx - 1 : prevIdx;
        if (cutAt >= minCutCp) {
          const beforeCut = candCps.slice(0, cutAt).join("");
          if (hasTrailingBareHeading(beforeCut)) continue;
          return beforeCut;
        }
      }
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    if (candCps[i] === "\n") {
      const cutAt = i > 0 && candCps[i - 1] === "\r" ? i - 1 : i;
      if (cutAt >= minCutCp) {
        const beforeCut = candCps.slice(0, cutAt).join("");
        if (hasTrailingBareHeading(beforeCut)) continue;
        return beforeCut;
      }
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_SENTENCE_END.has(ch)) return candCps.slice(0, i + 1).join("");
    if (ASCII_SENTENCE_END.has(ch) && i + 1 < candCps.length && /\s/.test(candCps[i + 1]!)) {
      return candCps.slice(0, i + 1).join("");
    }
  }

  for (let i = candCps.length - 1; i >= minCutCp; i--) {
    const ch = candCps[i]!;
    if (CJK_CLAUSE_SEP.has(ch) || ch === " " || ch === "\t") {
      return candCps.slice(0, i).join("");
    }
    if (ch === "," && i + 1 < candCps.length && candCps[i + 1] === " ") {
      return candCps.slice(0, i).join("");
    }
  }

  return candidate;
}
