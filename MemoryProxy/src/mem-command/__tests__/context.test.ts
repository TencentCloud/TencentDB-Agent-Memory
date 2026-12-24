import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../config.js";
import { __resetHookCacheRepoForTests, setHookCacheRepo, type HookCacheRepo } from "../../db/hookCacheRepo.js";
import { __resetInjectionPipelineForTests, getInjectionPipeline } from "../../injection/index.js";
import { renderKnowledgeToolsBlock } from "../../injection/injectors/knowledge-tools-injector.js";
import type { ContextBlock } from "../../injection/types.js";
import type { TdaiClient } from "../../tdai/client.js";
import type { ProxyConfig } from "../../types.js";
import { stageMemCommandIntercept } from "../../pipeline/stages/mem-command-intercept.js";
import { buildContextReceipt, estimateTokens } from "../commands/context.js";
import { executeMemCommand, parseCommandFromText, type MemCommandContext } from "../index.js";

const recordTdaiTurn = vi.hoisted(() => vi.fn(async () => {}));
const triggerSkillExtractIfReady = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../tdai/recorder.js", () => ({ recordTdaiTurn }));
vi.mock("../../skill/handler-glue.js", () => ({ triggerSkillExtractIfReady }));

const SESSION = { session_id: "s1", team_id: "t1", agent_id: "a1", user_id: "u1", space_id: "sp1" };

/** In-memory repo that records writes, so tests can prove the command is read-only. */
class FakeRepo implements HookCacheRepo {
  store = new Map<string, ContextBlock[]>();
  writes = 0;
  key = (...parts: string[]) => parts.join("/");
  seed(hookId: string, blocks: ContextBlock[], user = "u1") {
    this.store.set(this.key("sp1", user, "claude-code", "s1", hookId), blocks);
  }
  put() { this.writes++; }
  putMany() { this.writes++; }
  clearBySession() { this.writes++; }
  async get(sp: string, u: string, a: string, s: string, h: string) {
    return this.store.get(this.key(sp, u, a, s, h)) ?? null;
  }
  async getAllForSession() { return []; }
}

const text = (content: string, metadata?: Record<string, unknown>): ContextBlock => ({ type: "text", content, metadata });

function makeConfig(injectors = ["skill", "knowledge"]): ProxyConfig {
  const c = structuredClone(DEFAULT_CONFIG);
  c.injection = { ...c.injection, enabled: true, injectors, externalGatewayUrl: "http://gateway.test" };
  c.knowledge = { ...c.knowledge, enabled: true, serviceToken: "test-token" };
  return c;
}

function makeCtx(over: Partial<MemCommandContext> = {}): MemCommandContext {
  return {
    sessionKey: "s1", agentSource: "claude-code", config: makeConfig(), spaceId: "sp1", userId: "u1",
    apiKey: "", sessionInfo: SESSION, protocol: "anthropic", stream: false, args: "", ...over,
  };
}

const run = (ctx = makeCtx()) => executeMemCommand(parseCommandFromText("mem:context")!, ctx);

let repo: FakeRepo;
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "mem-context-"));
  vi.stubEnv("PROXY_DATA_DIR", dataDir);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetInjectionPipelineForTests();
  __resetHookCacheRepoForTests();
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  __resetInjectionPipelineForTests();
  repo = new FakeRepo();
  setHookCacheRepo(repo);
  recordTdaiTurn.mockClear();
  triggerSkillExtractIfReady.mockClear();
});

describe("mem:context", () => {
  it("accepts no arguments, like mem:sync", () => {
    expect(parseCommandFromText("MEM:Context")?.command).toBe("context");
    expect(parseCommandFromText("mem:context why is this so big")).toBeNull();
  });

  it("reports exactly the text the live pipeline adds to the request", async () => {
    repo.seed("skill-injector", [text("SKILL-CATALOG", { skillCount: 3 })]);
    repo.seed("skill-tools-injector", [text("SKILL-TOOLS-RECIPES")]);
    repo.seed("knowledge-tools-injector", [text("知识库说明")]);
    const config = makeConfig();

    const result = await run(makeCtx({ config }));
    const rows = result.data!.rows as Array<{ hookId: string; chars: number }>;

    const body = await getInjectionPipeline(config).process(
      { model: "m", system: "BASE", messages: [{ role: "user", content: "hi" }] },
      {
        protocol: "anthropic", traceId: "t", keyId: "k", modelId: "m", stream: false,
        agentSource: "claude-code", userId: "u1", spaceId: "sp1", custom: { session: SESSION },
      },
    );
    const sent = JSON.stringify(body);
    for (const injected of ["SKILL-CATALOG", "SKILL-TOOLS-RECIPES", "知识库说明"]) {
      expect(sent).toContain(injected);
      expect(rows.map((r) => r.chars)).toContain([...injected].length);
    }
    expect(rows).toHaveLength(3);
  });

  it("does not claim a cache miss is absent, because the pipeline injects it live", async () => {
    repo.seed("skill-injector", [text("SKILL-CATALOG", { skillCount: 1 })]);
    const config = makeConfig(["skill"]);
    const { messageText, data } = await run(makeCtx({ config }));
    expect(repo.writes).toBe(0);

    const body = await getInjectionPipeline(config).process(
      { model: "m", system: "BASE", messages: [{ role: "user", content: "hi" }] },
      {
        protocol: "anthropic", traceId: "t", keyId: "k", modelId: "m", stream: false,
        agentSource: "claude-code", userId: "u1", spaceId: "sp1", custom: { session: SESSION },
      },
    );
    expect(JSON.stringify(body)).toContain("<skill_tools>");

    expect(data!.missing).toEqual(["skill-tools-injector"]);
    expect(messageText).toContain("| Skill 工具说明 | 实时生成 / 无法确认 | 未知 | 未知 | — |");
    expect(messageText).toContain("已缓存部分合计");
  });

  it("treats a cached empty result as confirmed absent, unlike a miss", () => {
    const { text: out, missing } = buildContextReceipt([{ hookId: "knowledge-tools-injector", blocks: [] }]);
    expect(missing).toEqual([]);
    expect(out).toContain("没有注入任何");
    expect(out).not.toContain("实时生成");
  });

  it("ignores cached leftovers of a hook that is no longer enabled", async () => {
    repo.seed("knowledge-tools-injector", [text("STALE")]);
    const result = await run(makeCtx({ config: makeConfig(["skill"]) }));
    expect(result.data).toEqual({ rows: [], missing: ["skill-injector", "skill-tools-injector"] });
  });

  it("only reads the caller's own cache entry and never writes", async () => {
    repo.seed("skill-injector", [text("someone else's")], "u2");
    const result = await run();
    expect(result.data!.rows).toEqual([]);
    expect(result.messageText).toContain("不代表没有注入");
    expect(result.messageText).toContain("先发送一条普通消息");
    expect(result.messageText).toContain("缓存不可用");
    expect(repo.writes).toBe(0);
  });

  it("uses the pipeline's anonymous fallback when the user is unknown", async () => {
    repo.seed("skill-injector", [text("x")], "anonymous");
    expect((await run(makeCtx({ userId: "" }))).data!.rows).toHaveLength(1);
  });

  it("never echoes memory content", async () => {
    const { text: out } = buildContextReceipt([{
      hookId: "tdai-profile-memory-injector",
      blocks: [text("PRIVATE persona body", { l3Count: 1, l2IndexCount: 4 })],
    }]);
    expect(out).toContain("1 份 L3 画像，4 条 L2 场景索引");
    expect(out).not.toContain("PRIVATE");
  });

  it("lists knowledge names from the real renderer and keeps the table intact", () => {
    const content = renderKnowledgeToolsBlock(
      ["Pay | <b>`core`</b>", "w2", "w3", "w4", "w5", "w6"].map((name, i) => ({
        type: "wiki", knowledge_id: `k${i}`, name, service_url: "http://ks.test",
      })) as Parameters<typeof renderKnowledgeToolsBlock>[0],
      "sp1",
    )!;
    const row = buildContextReceipt([{ hookId: "knowledge-tools-injector", blocks: [text(content)] }])
      .text.split("\n").find((l) => l.includes("Knowledge"))!;
    expect(row).toContain("Pay b core /b、w2、w3、w4、w5 等 6 个");
    expect(row.split("|")).toHaveLength(7);
  });

  it("sorts by cost and counts CJK text as denser than ASCII", () => {
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("记忆中枢")).toBe(4);
    const { rows } = buildContextReceipt([
      { hookId: "ascii", blocks: [text("a".repeat(12))] },
      { hookId: "cjk", blocks: [text("记".repeat(10))] },
    ]);
    expect(rows.map((r) => r.hookId)).toEqual(["cjk", "ascii"]);
  });

  it("explains itself when nothing is bound or injection is off", async () => {
    const unbound = await run(makeCtx({ sessionInfo: {} }));
    expect(unbound.success).toBe(false);
    const config = makeConfig();
    config.injection.enabled = false;
    expect((await run(makeCtx({ config }))).messageText).toContain("没有启用");
  });
});

describe("memory capture of command output", () => {
  const intercept = (command: string) => stageMemCommandIntercept({
    enabled: true, body: { messages: [{ role: "user", content: command }] },
    agentSource: "claude-code", sessionKey: "s1", sessionInfo: SESSION, injectionSkipped: false,
    sessionJustRegistered: false, config: makeConfig(), spaceId: "sp1", userId: "u1", apiKey: "",
    callerUserKey: "uk", isStream: false, protocol: "anthropic", modelId: "m", upstreamUrl: "http://up.test",
    messages: [], createTdaiClientFn: () => ({}) as TdaiClient, bodyMessages: [],
    assistantContentFormat: "anthropic-blocks", startTime: new Date().toISOString(), keyId: "k",
    upstreamProtocol: "anthropic",
  });

  it("does not record mem:context as memory, but still records other commands", async () => {
    const res = await intercept("mem:context");
    expect(res?.status).toBe(200);
    expect(recordTdaiTurn).not.toHaveBeenCalled();
    expect(triggerSkillExtractIfReady).not.toHaveBeenCalled();

    await intercept("mem:help");
    expect(recordTdaiTurn).toHaveBeenCalledTimes(1);
    expect(triggerSkillExtractIfReady).toHaveBeenCalledTimes(1);
  });
});
