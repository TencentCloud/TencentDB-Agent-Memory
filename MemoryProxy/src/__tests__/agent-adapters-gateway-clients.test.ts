/**
 * Antigravity / Cursor 客户端适配回归测试。
 *
 * 覆盖 20 项 checklist 里可在单测层验证的部分：
 *   adapter 工厂与两个适配点、supported-agents 事实源、Core yaml 同步、
 *   header-only 契约、agent strategy、计费路径白名单、session id header。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { antigravityAdapter } from "../agent-adapters/antigravity.js";
import { cursorAdapter } from "../agent-adapters/cursor.js";
import { resolveAgentAdapter } from "../agent-adapters/index.js";
import {
  AUX_COMPACT_CONDITIONAL_TAIL, AUX_COMPACT_HEAD, AUX_CONDITIONAL_MARKER,
  AUX_GENERATOR_HEAD, auxFromSystem,
} from "../agent-adapters/aux-request.js";
import { DEFAULT_SUPPORTED_AGENTS, isSupportedAgent } from "../supported-agents.js";
import { extractSpaceIdFromPath } from "../credit-reporter.js";
import { isHeaderOnlyAgent } from "../session/preset.js";
import { extractSessionId, resolveSessionKeyFallback } from "../session/session-key.js";
import { resolveAgentStrategy } from "../pipeline/strategies/agent/index.js";
import { createApp } from "../server.js";
import { matchWhitelistEndpoint } from "../routes/whitelist.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("agent-adapters 分派", () => {
  it("antigravity / cursor 命中独立 adapter，未知客户端仍落 default", () => {
    expect(resolveAgentAdapter("antigravity").agentKind).toBe("antigravity");
    expect(resolveAgentAdapter("cursor").agentKind).toBe("cursor");
    expect(resolveAgentAdapter("windsurf").agentKind).toBe("unknown");
  });
});

describe.each([
  ["antigravity", antigravityAdapter, { "x-antigravity-request-kind": "title" }],
  ["cursor", cursorAdapter, { "x-cursor-request-purpose": "summary" }],
] as const)("%s adapter", (_name, adapter, auxHeaders) => {
  it("主请求恒 main，不误伤多轮对话", () => {
    expect(adapter.classifyRequest({ messages: [{ role: "user", content: "hello" }] })).toBe("main");
    expect(adapter.classifyRequest({
      messages: [
        { role: "system", content: "You are a title generator. Output only a thread title." },
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
      ],
    })).toBe("main");
  });

  it("显式辅助 header 与短请求 system marker 判 auxiliary", () => {
    expect(adapter.classifyRequest({ messages: [] }, undefined, auxHeaders)).toBe("auxiliary");
    expect(adapter.classifyRequest({
      messages: [
        { role: "system", content: "You are a title generator. You output ONLY a thread title." },
        { role: "user", content: "the conversation so far" },
      ],
    })).toBe("auxiliary");
    expect(adapter.classifyRequest({ messages: [] }, undefined, { "x-unrelated": "title" })).toBe("main");
  });

  it("extractUserText 兼容裸文本 / user_query wrapper / content blocks", () => {
    expect(adapter.extractUserText("帮我写个函数")).toBe("帮我写个函数");
    expect(adapter.extractUserText("<user_query>继续</user_query>")).toBe("继续");
    expect(adapter.extractUserText([
      { type: "text", text: "<system-reminder>内部元数据</system-reminder>" },
      { type: "text", text: "真正的问题" },
    ])).toContain("真正的问题");
    expect(adapter.extractUserText([{ type: "image_url", image_url: { url: "x" } }])).toBeNull();
  });
});

describe("AUX_SYSTEM_MARKER 行首锚定（review 负向回归）", () => {
  it("正常主请求的 system 含 conversation summary / title 子串时不误判 auxiliary", () => {
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a coding assistant. Keep a conversation summary in memory when the user asks; cite the conversation summary if helpful." },
          { role: "user", content: "帮我实现这个函数" },
        ],
      })).toBe("main");
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a helpful assistant. Generate a short conversation title for this chat later, but first answer the question." },
          { role: "user", content: "继续" },
        ],
      })).toBe("main");
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a title generator. You output ONLY a thread title." },
          { role: "user", content: "the conversation so far" },
        ],
      })).toBe("auxiliary");
    }
  });

  it("条件式主提示（only when ... otherwise）不误判 auxiliary", () => {
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a summary assistant only when the user explicitly asks for a summary; otherwise answer normally as a coding assistant." },
          { role: "user", content: "帮我实现这个函数" },
        ],
      })).toBe("main");
    }
  });

  it("逗号分隔的条件式主提示不误判 auxiliary", () => {
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a summary assistant. Only summarize when asked, otherwise code normally." },
          { role: "user", content: "帮我实现这个函数" },
        ],
      })).toBe("main");
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "Compact the conversation only when asked, otherwise code normally." },
          { role: "user", content: "继续" },
        ],
      })).toBe("main");
    }
  });

  it("compact the conversation 压缩句式仍判 auxiliary", () => {
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "Compact the conversation so far into a concise summary." },
          { role: "user", content: "the conversation so far" },
        ],
      })).toBe("auxiliary");
    }
  });

  it("生成器句式后缀的裸被动短语不参与短路（if asked / when needed 一致性）", () => {
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "You are a summary assistant. Return a concise summary when needed." },
          { role: "user", content: "帮我实现这个函数" },
        ],
      })).toBe("auxiliary");
      expect(adapter.classifyRequest({
        messages: [
          { role: "system", content: "Compact the conversation if asked." },
          { role: "user", content: "继续" },
        ],
      })).toBe("main");
    }
  });
});

describe("AUX_CONDITIONAL_MARKER 显式从句形态（review 回归）", () => {
  const cases: [string, "main" | "auxiliary"][] = [
    ["Compact the conversation if the user asks.", "main"],
    ["Compact the conversation when the user asks.", "main"],
    ["You are a summary assistant. Return a concise summary whenever the user asks.", "main"],
    ["You are a title generator. Output a title when requested.", "auxiliary"],
    ["You are a summary assistant. Return a concise summary, including key decisions if needed.", "auxiliary"],
    ["You are a summary assistant. Return a concise summary when needed.", "auxiliary"],
    ["Compact the conversation if asked.", "main"],
  ];

  it.each(cases)("%s → %s", (content, expected) => {
    const messages = [{ role: "system", content }, { role: "user", content: "帮我实现这个函数" }];
    expect(auxFromSystem(messages)).toBe(expected === "auxiliary");
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({ messages })).toBe(expected);
    }
  });
});


describe("会话标识稳定性（完成标准 #2）", () => {
  it("同一 sid 多次请求结果一致；SESSION_HEADER_PRIORITY 与大小写归一化生效", () => {
    const headers = { "x-conversation-id": "  sid-agy-1  ", "x-cursor-session-id": "conv-other" };
    expect(extractSessionId(headers)).toBe("sid-agy-1");
    expect(extractSessionId({ ...headers })).toBe("sid-agy-1");
    expect(extractSessionId({ ...headers }, {})).toBe("sid-agy-1");
    expect(extractSessionId({ "X-CURSOR-CONVERSATION-ID": " sid-cursor-2 " })).toBe("sid-cursor-2");
    expect(extractSessionId({ "x-antigravity-conversation-id": " sid-agy-only " })).toBe("sid-agy-only");
    expect(extractSessionId({ "x-parent-conversation-id": "parent-1", "x-conversation-id": "child-1" })).toBe("parent-1");
  });

  it("trim 后为空时回落 body.metadata；无 sid 时回落稳定 key 而非 traceId", () => {
    expect(extractSessionId({ "x-session-id": "   " }, { client_metadata: { session_id: " meta-sid " } })).toBe("meta-sid");
    expect(extractSessionId({ "x-session-id": "   " })).toBeNull();
    expect(resolveSessionKeyFallback(null, "key-1")).toBe("key-1");
    expect(resolveSessionKeyFallback("  sid-1  ", "key-1")).toBe("sid-1");
    expect(resolveSessionKeyFallback(null, "key-1")).toBe(resolveSessionKeyFallback(undefined, "key-1"));
  });
});

describe("supported-agents 事实源与 Core yaml 同步", () => {
  it("两个 agent 都是 openai-chat 且受支持", () => {
    for (const source of ["antigravity", "cursor"]) {
      expect(isSupportedAgent(source)).toBe(true);
      expect(DEFAULT_SUPPORTED_AGENTS.find((a) => a.agent_source === source)?.protocol).toBe("openai-chat");
    }
  });

  it("Core standalone yaml 的 upstream.supportedAgents 与常量一致", () => {
    const yaml = readFileSync(resolve(repoRoot, "MemoryCore/tdai-gateway.standalone.yaml"), "utf8");
    for (const agent of DEFAULT_SUPPORTED_AGENTS) {
      expect(yaml).toContain(`- agent_source: ${agent.agent_source}`);
    }
  });

  it("Core fallback 常量与 Proxy 事实源一一对应（yaml 未配置时不会漏 agent）", () => {
    const file = readFileSync(resolve(repoRoot, "MemoryCore/src/metadata/default-supported-agents.ts"), "utf8");
    const body = file.slice(file.indexOf("export const DEFAULT_SUPPORTED_AGENTS_FALLBACK"));
    const sources = [...body.matchAll(/agent_source:\s*"([^"]+)"/g)].map((m) => m[1]);
    const protocols = [...body.matchAll(/protocol:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(sources).toEqual(DEFAULT_SUPPORTED_AGENTS.map((a) => a.agent_source));
    expect(protocols).toEqual(DEFAULT_SUPPORTED_AGENTS.map((a) => a.protocol));
    expect(sources).toContain("antigravity");
    expect(sources).toContain("cursor");
  });
});

describe("header-only 契约", () => {
  it("两个 agent 都在 HEADER_ONLY_AGENTS 且 strategy 关闭 form", () => {
    for (const source of ["antigravity", "cursor"]) {
      expect(isHeaderOnlyAgent(source)).toBe(true);
      const strategy = resolveAgentStrategy(source);
      expect(strategy.agentKind).toBe(source);
      expect(strategy.supportsSessionForm).toBe(false);
      expect(strategy.bypassOnPresetFail).toBe(true);
      expect(strategy.stageGates.modelGate).toBe(true);
    }
  });
});

describe("计费路径与会话标识", () => {
  it("extractSpaceIdFromPath 认两个新 agent 前缀，拒绝相似前缀", () => {
    expect(extractSpaceIdFromPath("/antigravity/default/v1/chat/completions")).toBe("default");
    expect(extractSpaceIdFromPath("/cursor/mem-demo/v1/models")).toBe("mem-demo");
    expect(extractSpaceIdFromPath("/proxyfake/default/v1/models")).toBeNull();
  });

  it("专属 session header 参与提取（大小写不敏感）", () => {
    expect(extractSessionId({ "X-Antigravity-Conversation-Id": " agy-1 " })).toBe("agy-1");
    expect(extractSessionId({ "x-cursor-conversation-id": "cur-1" })).toBe("cur-1");
    expect(extractSessionId({}, { client_metadata: { session_id: "meta-1" } })).toBe("meta-1");
  });
});
describe("server 路由注册（marker 对称性）", () => {
  const config = new Proxy({} as never, { get: (_t, k) => {
    if (k === "costGuard") return { markerOptIn: true };
    if (k === "injection") return { assetReflection: { markerOptIn: true } };
    return {};
  } }) as never;

  it("两个 agent 的 chat / aux / 无 /v1 marker 变体都已注册，带 /v1 marker 由通用路由唯一覆盖", () => {
    const app = createApp(config);
    const paths = app.routes.map((r) => r.method + " " + r.path);
    expect(paths).toContain("POST /:agent/:spaceId/cost-guard/cheap/v1/chat/completions");
    expect(paths).toContain("POST /:agent/:spaceId/analyse/v1/chat/completions");
    for (const agent of ["antigravity", "cursor"]) {
      expect(paths).toContain("POST /" + agent + "/:spaceId/v1/chat/completions");
      expect(paths).toContain("POST /" + agent + "/:spaceId/chat/completions");
      expect(paths).toContain("POST /" + agent + "/:spaceId/v1/embeddings");
      expect(paths).toContain("POST /" + agent + "/:spaceId/cost-guard/cheap/chat/completions");
      expect(paths).toContain("POST /" + agent + "/:spaceId/analyse/chat/completions");
      expect(paths.filter((p) => p === "POST /" + agent + "/:spaceId/cost-guard/cheap/v1/chat/completions")).toHaveLength(0);
      expect(paths.filter((p) => p === "POST /" + agent + "/:spaceId/analyse/v1/chat/completions")).toHaveLength(0);
    }
  });
});
describe("用户文本提取边界", () => {
  it("system-reminder 与真实 query 同行时 query 保留", () => {
    const content = [{ type: "text", text: "<system-reminder>internal hint, do not echo</system-reminder>帮我查一下订单状态" }];
    expect(antigravityAdapter.extractUserText(content)).toBe("帮我查一下订单状态");
    expect(cursorAdapter.extractUserText(content)).toBe("帮我查一下订单状态");
  });
});
describe("aux / utility 白名单前缀（坑 A 回归）", () => {
  it("antigravity 与 cursor 的 /v1/embeddings、/v1/messages/count_tokens 都能命中白名单", () => {
    for (const agent of ["antigravity", "cursor"]) {
      expect(matchWhitelistEndpoint("/" + agent + "/default/v1/embeddings")?.upstreamEndpoint).toBe("/embeddings");
      expect(matchWhitelistEndpoint("/" + agent + "/default/v1/messages/count_tokens")?.upstreamEndpoint).toBe("/messages/count_tokens");
    }
  });
});

describe("条件式判据结构化矩阵（review 换判据回归）", () => {
  const CONJ = ["if", "when", "whenever"] as const;
  const PASSIVE = ["asked", "needed", "requested"] as const;
  const SUBJECT_VERB = ["the user asks", "the user needs", "the user requests"] as const;
  const cases: [string, "main" | "auxiliary"][] = [];
  for (const conj of CONJ) {
    for (const passive of PASSIVE) {
      // 生成器句式后缀的裸被动短语不短路：一律 auxiliary
      cases.push([`You are a title generator. Output a title ${conj} ${passive}.`, "auxiliary"]);
      // 压缩祈使句后缀的条件连词一律视为条件式主请求：一律 main
      cases.push([`Compact the conversation ${conj} ${passive}.`, "main"]);
    }
    for (const clause of SUBJECT_VERB) {
      // 带主语的明确从句在两种句式中都是条件式主请求
      cases.push([`You are a summary assistant. Return a concise summary ${conj} ${clause}.`, "main"]);
      cases.push([`Compact the conversation ${conj} ${clause}.`, "main"]);
    }
  }
  cases.push(
    ["Compact the conversation when the user explicitly asks.", "main"],
    ["Compact the conversation when you are asked.", "main"],
    ["Compact the conversation if the user wants it.", "main"],
    ["You are a title generator. Output a title when asked.", "auxiliary"],
    ["You are a title generator. Output a title if needed.", "auxiliary"],
  );

  it("矩阵的判据组件自身一致（生成器头 / 压缩头 / 强条件 / 压缩条件后缀）", () => {
    expect(AUX_GENERATOR_HEAD.test("You are a title generator. Output a title when asked.")).toBe(true);
    expect(AUX_COMPACT_HEAD.test("Compact the conversation if the user asks.")).toBe(true);
    expect(AUX_CONDITIONAL_MARKER.test("Output a title when requested.")).toBe(false);
    expect(AUX_CONDITIONAL_MARKER.test("when the user explicitly asks")).toBe(true);
    expect(AUX_COMPACT_CONDITIONAL_TAIL.test("so far into a concise summary")).toBe(false);
  });

  it.each(cases)("%s → %s", (content, expected) => {
    const messages = [{ role: "system", content }, { role: "user", content: "帮我实现这个函数" }];
    expect(auxFromSystem(messages)).toBe(expected === "auxiliary");
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({ messages })).toBe(expected);
    }
  });
});

/** 对抗审查验收矩阵：句首形态 × 连词 × 从句谓语槽 × 标点/句界/长度/大小写变体。
 * 口径（历轮 review 写死）：带主语从句属整句条件式主请求例外，优先于生成器头；
 * 压缩祈使句后缀裸被动一律 main；强分支词保守落 main；正常 system prompt 恒 main。 */
describe("条件式判据对抗验收矩阵（换判据后口径写死）", () => {
  const rows: [string, string, "main" | "auxiliary"][] = [
    // 生成器头 + you 被动 / 强分支词 / 特殊动词（带主语从句优先，裸被动不短路）
    ["Y1", "You are a title generator. Output a title when you are asked.", "main"],
    ["Y2", "You are a title generator. Output a title whenever you are asked.", "main"],
    ["Y3", "You are a title generator. Output a title if you are asked.", "main"],
    ["E1", "You are a title generator. Output a concise title, otherwise no output.", "main"],
    ["E2", "You are a summary assistant. Return a concise summary unless the summary would be empty.", "main"],
    ["E3", "You are a title generator. Output a title only when asked.", "main"],
    ["E7", "You are a title generator.\nOutput a title when the user\nexplicitly asks if needed.", "main"],
    ["GEN", "You are a title generator. Generate a single title when asked.", "auxiliary"],
    ["INCL", "You are a summary assistant. Include key decisions if needed.", "auxiliary"],
    ["E12", "You are a title generator. Output a title when the user has explicitly and repeatedly indicated in the conversation that they really wants one.", "main"],
    ["E11", "You are a title generator. Output a title when asked. " + "x".repeat(100), "main"],
    // 压缩祈使头：条件从句 / 强分支 / 习语 / 句界 / 长度 / 大小写 / 标点
    ["E4", "Compact the conversation. If needed, keep only the decisions.", "main"],
    ["E5", "Compact the conversation when it gets long.", "main"],
    ["E6", "Compact the conversation if it exceeds 100k tokens, keeping all decisions.", "main"],
    ["E8", "COMPACT THE CONVERSATION IF ASKED.", "main"],
    ["E9", "Compact the conversation; if asked, keep only decisions.", "main"],
    ["E13", "Compact the conversation if asked", "main"],
    ["E14", "  Compact the conversation if asked.  ", "main"],
    ["IDIOM1", "Compact the conversation into a what-if analysis.", "auxiliary"],
    ["IDIOM2", "Compact the conversation even if nothing happened.", "auxiliary"],
    ["IDIOM3", "Compact the conversation when it comes to code, keep decisions.", "auxiliary"],
    ["IDIOM4", "Compact the conversation when all is said and done.", "auxiliary"],
    ["IDIOM5", "Compact the conversation as if nothing happened.", "auxiliary"],
    ["E10", "Compact the conversation into a concise summary, keeping all key decisions, action items, open questions, and any code snippets verbatim for downstream reconstruction.", "auxiliary"],
    // 跨句混合主提示：第二句是正常回答指令时恒 main（INV5）
    ["CROSS1", "You are a title generator. Output a title when asked. Answer normally.", "main"],
    ["CROSS2", "You are a title generator. Output a title when asked. Answer the user question normally.", "main"],
    ["CROSS3", "Compact the conversation so far into a concise summary. Answer the user question normally.", "main"],
    ["CROSS4", "Compact the conversation so far into a concise summary. Now answer the user question.", "main"],
    ["CROSS5", "You are a title generator. Output a title when asked.\nAnswer the user question normally.", "main"],
    // 正常 system prompt 恒 main（含 conversation summary / title / compaction 子串 + 全部条件词）
    ["P1", "You are a coding assistant. Keep a conversation summary in memory when the user asks; cite the conversation summary if helpful.", "main"],
    ["P2", "You are a helpful assistant. Generate a short conversation title for this chat later, but first answer the question.", "main"],
    ["P3", "You are a coding assistant. Answer normally, but compact the conversation when the user explicitly asks.", "main"],
    ["P4", "You are a coding assistant. If the user asks for a summary, otherwise answer normally, keep the reply short.", "main"],
    ["P5", "You are a coding assistant. Compaction assistant is disabled unless the user asks for it.", "main"],
    ["P6", "You are a coding assistant. Whenever the user requests a title, output a single short thread title.", "main"],
    ["P7", "You are a coding assistant. Respond in Chinese if needed, and keep a conversation summary in memory.", "main"],
    // 句界绕过与固定习语（对抗审查残余反例，句界 . ! ? ; 换行等价）
    ["X2", "You are a title generator. Answer the user question normally.", "main"],
    ["X3", "You are a title generator. Answer normally, then code.", "main"],
    ["X4", "You are a title generator. Output a title when asked! Answer normally.", "main"],
    ["X5", "You are a title generator. Output a title when asked\nAnswer normally.", "main"],
    ["X7", "Compact the conversation, then answer the user question normally.", "main"],
    ["X19", "You are a title generator, but answer the user question normally.", "main"],
    ["X9", "Compact the conversation as  if nothing happened.", "auxiliary"],
    ["X10", "Compact the conversation as-if nothing happened.", "auxiliary"],
    ["X11", "Compact the conversation into a what-if analysis.", "auxiliary"],
    ["X12", "Compact the conversation even if nothing happened.", "auxiliary"],
    ["X13", "Compact the conversation when it comes to code, keep decisions.", "auxiliary"],
    ["X14", "Compact the conversation when all is said and done.", "auxiliary"],
    ["X15", "Compact the conversation since when the log is long.", "main"],
    ["X16", "Compact the conversation if only briefly.", "auxiliary"],
    ["X18", "You are a title generator. Output a title when the user " + "a".repeat(45) + " asks.", "main"],
    // ② 必要性守卫：① 不认非人称主语 it / 谓语 gets/exceeds
    ["E5", "Compact the conversation when it gets long.", "main"],
    ["E6", "Compact the conversation if it exceeds 100k tokens, keeping all decisions.", "main"],
  ];

  it("INV-B 明确从句在两种头形态下都 main（含 you are asked / it gets long / it exceeds）", () => {
    for (const clause of ["when the user explicitly asks", "when you are asked", "if the user wants it", "when it gets long", "if it exceeds 100k tokens"]) {
      const messages = [{ role: "system", content: `Compact the conversation ${clause}.` }];
      expect(auxFromSystem(messages)).toBe(false);
    }
  });

  it("INV-C 句界：后半句出现正常回答指令时恒 main，! ? , 换行与 . ; 等价", () => {
    for (const tail of [". Answer normally.", "! Answer normally.", "? Answer normally.", "; Answer normally.", "\nAnswer normally.", ", then answer the user question normally."]) {
      const messages = [{ role: "system", content: `You are a title generator. Output a title when asked${tail}` }, { role: "user", content: "x" }];
      expect(auxFromSystem(messages)).toBe(false);
    }
  });

  it("判据组件：固定习语/话题状语不认作条件从句，从句谓语槽才认", () => {
    for (const idiom of ["as if nothing happened", "what-if analysis", "even if nothing happened", "when it comes to code", "when all is said and done"]) {
      expect(AUX_COMPACT_CONDITIONAL_TAIL.test(idiom)).toBe(false);
    }
    for (const clause of ["if asked", "whenever needed", "when the user explicitly asks", "when it gets long", "if it exceeds 100k tokens"]) {
      expect(AUX_COMPACT_CONDITIONAL_TAIL.test(clause)).toBe(true);
    }
  });

  it("INV1 矩阵一致性：同一裸被动短语在 3 连词 × 2 句式下各自同一值", () => {
    for (const passive of ["asked", "needed", "requested"]) {
      const generator = ["if", "when", "whenever"].map((c) =>
        auxFromSystem([{ role: "system", content: `You are a title generator. Output a title ${c} ${passive}.` }]));
      const compact = ["if", "when", "whenever"].map((c) =>
        auxFromSystem([{ role: "system", content: `Compact the conversation ${c} ${passive}.` }]));
      expect(new Set(generator).size).toBe(1);
      expect(new Set(compact).size).toBe(1);
      expect(generator[0]).toBe(true);
      expect(compact[0]).toBe(false);
    }
  });

  it.each(rows)("%s %s → %s", (_id, content, expected) => {
    const messages = [{ role: "system", content }, { role: "user", content: "帮我实现这个函数" }];
    expect(auxFromSystem(messages)).toBe(expected === "auxiliary");
    for (const adapter of [antigravityAdapter, cursorAdapter]) {
      expect(adapter.classifyRequest({ messages })).toBe(expected);
    }
  });
});
