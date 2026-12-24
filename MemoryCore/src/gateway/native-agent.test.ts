import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDefaultRegistry } from "../metadata/config/param-registry.js";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { ConfigParamService } from "../metadata/service/config-param-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import * as router from "./v2-router.js";

const caller = { session_id: "agy-" + randomUUID(), team_id: "team", agent_id: "agent" };
const event = (step: number) => ({ step, fragment: 0, role: "user", content: "text " + step });
const headers = { authorization: "Bearer test", "x-tdai-service-id": "demo", "x-tdai-user-key": "local" };
const append = "capture/append";

describe("native agent permissions and capture", () => {
  const store = new SqliteMetadataStore(":memory:");
  const registry = loadDefaultRegistry();
  const config = new ConfigParamService(store, registry);
  const metadata = {
    nativeState: store, configParams: config,
    verifyAuth: vi.fn(async () => ({ user_id: "owner", status: "active" })),
    canCaptureNativeSession: vi.fn(async () => true),
    ensureChatMemoryAsset: vi.fn(),
    getVisibleFixedAsset: vi.fn(),
    listAgentFixedAssetsWithDetail: vi.fn(async () => ({ items: [], total: 0 })),
  };
  const write = vi.fn(async (_record: { id: string }) => true);
  const read = vi.fn(async () => []);
  const skill = vi.fn<NonNullable<router.V2RouterDeps["appendNativeSkill"]>>(async (_body, _auth, requestId) =>
    router.successEnvelope({ count: 1 }, requestId));
  const quota = vi.fn(async () => ({ allowed: true }));
  const queue = vi.fn(() => true);
  const deps = {
    getMetadataService: async () => metadata,
    getStore: () => ({ upsertL0: write, isFtsAvailable: () => true, searchL1Fts: read }),
    quotaManager: { checkMemoryQuota: quota, reportMemoryAdded: vi.fn(async () => {}) },
    isNativeSkillAvailable: queue, appendNativeSkill: skill, flushNativeSkill: skill,
    getStorage: vi.fn(), getEmbedding: vi.fn(), notifyPipeline: vi.fn(async () => {}),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as router.V2RouterDeps;
  const request = async (path: string, extra: object = {}, key = "local") => {
    const send = vi.fn();
    const body = { ...caller, ...extra };
    await router.handleV2Route({ headers: { ...headers, "x-tdai-user-key": key } } as never,
      {} as never, "/v3/native/antigravity/" + path, "POST", async <T>() => body as T, send, deps);
    return send.mock.calls[0][2];
  };
  beforeEach(async () => {
    quota.mockReset().mockResolvedValue({ allowed: true });
    queue.mockReset().mockReturnValue(true);
    store.init();
    await config.initDefaults(registry);
    await config.setGlobalParam("team_memory", "enabled", "1");
    for (const type of ["chat_memory", "llm_wiki", "code_graph", "skill"]) {
      await config.setUserParam("owner", "asset_type", type + ".enabled", "1");
    }
  });
  afterEach(() => store.close());

  it("derives the user from the key and checks every request before any binding", async () => {
    expect(await request("binding/resolve", {}, "")).toMatchObject({ code: 401 });
    expect(await request("binding/resolve", { user_id: "someone" })).toMatchObject({ code: 403 });
    metadata.verifyAuth.mockResolvedValueOnce({ user_id: "owner", status: "inactive" });
    expect(await request("binding/resolve")).toMatchObject({ code: 401 });
    expect(await request("binding/check")).toMatchObject({ code: 404 });
    expect(await request("binding/resolve")).toMatchObject({ data: { user_id: "owner" } });
  });

  it("a runtime master switch stops existing sessions, stateless reads and new bindings", async () => {
    expect((await request("binding/resolve")).code).toBe(0);
    await config.setGlobalParam("team_memory", "enabled", "0");
    for (const path of ["binding/check", "binding/resolve", append, "context", "assets/query", "skill/flush"]) {
      const session_id = path === "assets/query" ? undefined : caller.session_id;
      expect(await request(path, { event: event(1), operation: "memory.find", query: "text", session_id }))
        .toMatchObject({ code: 403, message: "TEAM_MEMORY_DISABLED" });
    }
    expect(write).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(skill).not.toHaveBeenCalled();
  });

  it("applies the effective asset switch to both the catalog and direct reads", async () => {
    await request("binding/resolve");
    for (const type of ["chat_memory", "skill", "code_graph", "llm_wiki"]) {
      await config.setUserParam("owner", "asset_type", type + ".enabled", "0");
      metadata.getVisibleFixedAsset.mockResolvedValueOnce({ asset_id: "mine", asset_type: type });
      const result = await request("assets/query", { operation: "asset.inspect", asset_id: "mine", session_id: undefined });
      expect(result.message).toBe("ASSET_TYPE_DISABLED");
      const page = await request("context", { include_assets: true, phase: "startup" });
      expect(page.data.asset_page.items).toEqual([]);
      if (type === "chat_memory") {
        expect(metadata.listAgentFixedAssetsWithDetail).toHaveBeenCalledWith(expect.objectContaining({
          asset_types: ["skill", "llm_wiki", "code_graph"],
        }));
      }
    }
    expect(metadata.listAgentFixedAssetsWithDetail).toHaveBeenCalledTimes(3);
    expect((await request("assets/query", { operation: "memory.find", query: "test" })).code).toBe(403);
    expect((await request("context", { phase: "turn" })).code).toBe(403);
    expect((await request(append, { event: event(0) })).code).toBe(403);
    expect((await request(append, { event: event(0), channel: "skill" })).code).toBe(403);
    expect((await request("skill/flush")).code).toBe(403);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(skill).not.toHaveBeenCalled();
  });

  it("loads a page of 100 visible Skills with one bulk lookup and preserves binding order", async () => {
    const user = store.createUser({ auth_provider: "local", external_id: "local", username: "local" });
    const team = store.createTeam({ name: "Test", owner_user_id: user.user_id });
    const owner = { team_id: team.team_id, owner_user_id: user.user_id };
    const agent = store.createAgent({ ...owner, name: "Test" });
    const bindings = Array.from({ length: 112 }, (_, i) => {
      const asset = store.createAsset({
        ...owner, asset_id: "skill-" + randomUUID(), name: "Skill " + i, asset_type: "skill", source_type: "manual",
      });
      return { asset_id: asset.asset_id, asset_type: "skill" as const, priority: i % 100, created_by: user.user_id };
    });
    store.setAgentFixedAssets(agent.agent_id, bindings);
    const detail = vi.spyOn(store, "getAssetById");
    const page = vi.spyOn(store, "getAssetsByIds");
    const result = await new MetadataService(store).listAgentFixedAssetsWithDetail({
      agent_id: agent.agent_id, asset_types: ["skill"], apply_visibility_filter: true, limit: 100, offset: 0,
    });
    expect(result.total).toBe(112);
    expect(result.items).toHaveLength(100);
    expect(page).toHaveBeenCalledExactlyOnceWith(result.items.map(row => row.asset_id));
    expect(detail).not.toHaveBeenCalled();
  });

  it("validates the entire batch and acknowledges only the successful prefix before a quota rejection", async () => {
    const events = [event(0), event(1), event(2)];
    quota.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });
    const first = await request(append, { events });
    expect(metadata.verifyAuth).toHaveBeenCalledTimes(1);
    expect(metadata.canCaptureNativeSession).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject({ code: 0, message: "ok", request_id: expect.any(String) });
    expect(first.data.results).toMatchObject([
      { code: 0, message: "ok", request_id: first.request_id,
        data: { event_id: caller.session_id + ":0:0", receipt: expect.any(String), duplicate: false } },
      { code: 4291, message: "MEMORY_LIMIT_EXCEEDED", request_id: first.request_id, data: { retryable: false } },
    ]);
    expect(write).toHaveBeenCalledTimes(1);
    const retry = await request(append, { events });
    expect(retry.data.results).toMatchObject(events.map(({ step }) => ({
      code: 0, message: "ok", request_id: retry.request_id,
      data: { event_id: caller.session_id + ":" + step + ":0", duplicate: step === 0 },
    })));
    expect(write).toHaveBeenCalledTimes(3);
    expect((await request(append, { events: [event(3), {}] })).code).toBe(400);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("reuses the same native L0 ID on retry and counts only confirmed writes", async () => {
    write.mockResolvedValueOnce(false);
    const input = { event: event(8) };
    expect(await request(append, input)).toMatchObject({ code: 503, message: "STORE_UNAVAILABLE", data: { retryable: true } });
    expect(await request(append, { event: { ...input.event, content: "changed" } }))
      .toMatchObject({ code: 409, message: "EVENT_CONFLICT" });
    expect(deps.notifyPipeline).not.toHaveBeenCalled();
    expect(deps.quotaManager!.reportMemoryAdded).not.toHaveBeenCalled();
    expect(await request(append, input)).toMatchObject({
      code: 0, message: "ok", request_id: expect.any(String),
      data: { event_id: caller.session_id + ":8:0", receipt: expect.any(String), duplicate: false },
    });
    expect(await request(append, input)).toMatchObject({ code: 0, data: { duplicate: true } });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[0][0].id).toBe(write.mock.calls[1][0].id);
    expect(deps.notifyPipeline).toHaveBeenCalledTimes(1);
    expect(deps.quotaManager!.reportMemoryAdded).toHaveBeenCalledTimes(1);
  });

  it.each(["skill", "chat"])("retains the lease after an ambiguous %s response", async channel => {
    const input = { channel, event: event(7) };
    if (channel === "skill") {
      skill.mockResolvedValueOnce(router.errorEnvelope(50001, "internal error", "skill"));
    } else {
      vi.spyOn(router, "handleConversationAdd").mockResolvedValueOnce(router.successEnvelope({}, "chat"));
    }
    expect(await request(append, input)).toMatchObject({
      code: 503, message: "CAPTURE_UNCONFIRMED", data: { retryable: true },
    });
    expect(await request(append, input)).toMatchObject({
      code: 409, message: "IN_PROGRESS", data: { retryable: true, retry_after_ms: expect.any(Number) },
    });
    expect(await request(append, { channel, event: { ...input.event, content: "changed" } }))
      .toMatchObject({ code: 409, message: "EVENT_CONFLICT" });
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + 16_000);
    expect(await request(append, input)).toMatchObject({ code: 0, data: { duplicate: false } });
    expect(await request(append, input)).toMatchObject({ code: 0, data: { duplicate: true } });
    expect(channel === "skill" ? skill : router.handleConversationAdd).toHaveBeenCalledTimes(2);
  });

  it("keeps the confirmed prefix and prevents immediate re-entry after a receipt failure", async () => {
    const replace = store.replaceNativeState.bind(store);
    const spy = vi.spyOn(store, "replaceNativeState").mockImplementation((key, expected, value) => {
      if (value && JSON.parse(value).result?.count === 2) throw new Error("receipt write failed");
      return replace(key, expected, value);
    });
    skill.mockResolvedValueOnce(router.successEnvelope({ count: 1 }, "first"))
      .mockResolvedValueOnce(router.successEnvelope({ count: 2 }, "second"));
    const input = { channel: "skill", events: [event(1), event(2), event(3)] };
    const first = await request(append, input);
    expect(first.data.results).toMatchObject([
      { code: 0, data: { duplicate: false } }, { code: 503, data: { retryable: true } },
    ]);
    spy.mockRestore();
    const retry = await request(append, input);
    expect(retry.data.results).toMatchObject([
      { data: { duplicate: true } }, { code: 409, message: "IN_PROGRESS", data: { retryable: true } },
    ]);
    expect(skill).toHaveBeenCalledTimes(2);
  });

  it("refuses uncoordinated Skill writes, without blocking chat", async () => {
    queue.mockReturnValue(false);
    expect((await request(append, { event: event(1), channel: "skill" })).message).toBe("SKILL_SHARED_QUEUE_REQUIRED");
    expect((await request("skill/flush")).message).toBe("SKILL_SHARED_QUEUE_REQUIRED");
    expect(skill).not.toHaveBeenCalled();
    expect((await request(append, { event: event(1) })).code).toBe(0);
  });
});
