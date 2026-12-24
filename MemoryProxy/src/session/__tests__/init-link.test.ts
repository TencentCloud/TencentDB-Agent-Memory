import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ProxyConfig } from "../../types.js";
import type { MetadataClient } from "../../meta/client.js";
import { buildConfig, DEFAULT_CONFIG } from "../../config.js";
import { createApp } from "../../server.js";
import { registerSessionInitLinkRoutes } from "../../routes/session-init-link.js";
import { SessionStore, getSessionStore, __resetSessionStoreForTests } from "../store.js";
import type { SessionInitState, TeamOption } from "../types.js";
import { isDshHeadless, isHermesHeadless } from "../client-capabilities.js";
import {
  createOrReusePendingToken,
  validateInitLinkToken,
  claimInitLinkToken,
  completeInitLinkToken,
  releaseInitLinkToken,
  invalidateInitLinkTokensForSession,
  buildInitLinkUrl,
  buildInitLinkNotice,
  __resetInitLinkStoreForTests,
  __initLinkStoreSizeForTests,
  DEFAULT_TTL_MINUTES,
} from "../init-link.js";

const baseParams = {
  compositeKey: "hermes:ses_123",
  sessionId: "ses_123",
  agentSource: "hermes",
  userId: "u1",
  userKey: "sk-test-1",
  spaceId: "sp1",
  purpose: "init" as const,
};

const routeTeams: TeamOption[] = [
  {
    team_id: "team-1",
    team_name: "Team One",
    agents: [
      { agent_id: "agent-1", agent_name: "Agent One" },
      { agent_id: "agent-2", agent_name: "Agent Two" },
    ],
    tasks: [{ task_id: "task-1", task_name: "Task One" }],
  },
  {
    team_id: "team-2",
    team_name: "Team Two",
    agents: [{ agent_id: "agent-other", agent_name: "Agent Other" }],
    tasks: [{ task_id: "task-other", task_name: "Task Other" }],
  },
];

// ── 1. Token store lifecycle, lease expiry, eviction & invalidation ─────────

describe("init-link token store", () => {
  beforeEach(() => {
    __resetInitLinkStoreForTests();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("mints 256-bit tokens, clamps TTL, and refreshes userKey on pending reuse", () => {
    const first = createOrReusePendingToken({
      ...baseParams,
      ttlMinutes: Number.POSITIVE_INFINITY,
    });
    expect(first.created).toBe(true);
    expect(first.record.token).toMatch(/^[0-9a-f]{64}$/);
    expect(first.record.expiresAt - first.record.createdAt).toBe(DEFAULT_TTL_MINUTES * 60_000);

    const reused = createOrReusePendingToken({
      ...baseParams,
      userKey: "sk-rotated-2",
    });
    expect(reused.created).toBe(false);
    expect(reused.record.token).toBe(first.record.token);
    expect(reused.record.userKey).toBe("sk-rotated-2");

    const capped = createOrReusePendingToken({
      ...baseParams,
      sessionId: "ses_capped",
      compositeKey: "hermes:ses_capped",
      ttlMinutes: 999,
    });
    expect(capped.record.expiresAt - capped.record.createdAt).toBe(60 * 60_000);
  });

  it("handles claim -> release / lease-expiry / complete -> consumed transitions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));

    const { record } = createOrReusePendingToken({ ...baseParams, ttlMinutes: 5 });
    const claim1 = claimInitLinkToken(record.token);
    expect(claim1.ok).toBe(true);
    if (!claim1.ok) throw new Error("expected claim1 ok");

    // Concurrent validate/claim sees processing.
    expect(validateInitLinkToken(record.token)).toEqual({ ok: false, reason: "processing" });
    expect(completeInitLinkToken(record.token, "wrong-claim")).toEqual({
      ok: false,
      reason: "claim_mismatch",
    });

    // After 60s processing lease expires, token returns to pending automatically.
    vi.advanceTimersByTime(61_000);
    expect(validateInitLinkToken(record.token).ok).toBe(true);

    const claim2 = claimInitLinkToken(record.token);
    expect(claim2.ok).toBe(true);
    if (!claim2.ok) throw new Error("expected claim2 ok");
    expect(releaseInitLinkToken(record.token, claim2.claimId).ok).toBe(true);

    const claim3 = claimInitLinkToken(record.token);
    expect(claim3.ok).toBe(true);
    if (!claim3.ok) throw new Error("expected claim3 ok");
    expect(completeInitLinkToken(record.token, claim3.claimId).ok).toBe(true);
    expect(validateInitLinkToken(record.token)).toEqual({ ok: false, reason: "consumed" });

    // Expired pending token reports expired.
    const expiring = createOrReusePendingToken({
      ...baseParams,
      sessionId: "ses_exp",
      compositeKey: "hermes:ses_exp",
      ttlMinutes: 1,
    });
    vi.advanceTimersByTime(61_000);
    expect(validateInitLinkToken(expiring.record.token)).toEqual({ ok: false, reason: "expired" });
  });

  it("evicts consumed tokens before older pending tokens and fails when all 100 are processing", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));

    // Slot 0: oldest pending token (created first).
    const oldestPending = createOrReusePendingToken({
      ...baseParams,
      sessionId: "s-0",
      compositeKey: "dsh:s-0",
    });
    vi.advanceTimersByTime(1000);

    // Slot 1: newer consumed token (created AFTER s-0).
    const newerConsumed = createOrReusePendingToken({
      ...baseParams,
      sessionId: "s-1",
      compositeKey: "dsh:s-1",
    });
    const claim = claimInitLinkToken(newerConsumed.record.token);
    if (!claim.ok) throw new Error("claim failed");
    completeInitLinkToken(newerConsumed.record.token, claim.claimId);

    // Fill remaining 98 slots with active processing claims.
    for (let i = 2; i < 100; i++) {
      const { record } = createOrReusePendingToken({
        ...baseParams,
        sessionId: `s-${i}`,
        compositeKey: `dsh:s-${i}`,
      });
      claimInitLinkToken(record.token);
    }
    expect(__initLinkStoreSizeForTests()).toBe(100);

    // Next mint MUST evict newer consumed s-1 while keeping older pending s-0 alive.
    const next = createOrReusePendingToken({
      ...baseParams,
      sessionId: "s-100",
      compositeKey: "dsh:s-100",
    });
    expect(next.created).toBe(true);
    expect(validateInitLinkToken(newerConsumed.record.token)).toEqual({ ok: false, reason: "not_found" });
    expect(validateInitLinkToken(oldestPending.record.token).ok).toBe(true);

    // Claim the two pending tokens so all 100 slots are processing -> next mint throws full.
    claimInitLinkToken(oldestPending.record.token);
    claimInitLinkToken(next.record.token);
    expect(() =>
      createOrReusePendingToken({
        ...baseParams,
        sessionId: "s-101",
        compositeKey: "dsh:s-101",
      }),
    ).toThrow(/full/);
  });

  it("invalidateInitLinkTokensForSession removes siblings while preserving keepToken", () => {
    const initTok = createOrReusePendingToken(baseParams).record.token;
    const rebindTok = createOrReusePendingToken({ ...baseParams, purpose: "rebind" }).record.token;
    const claim = claimInitLinkToken(initTok);
    if (!claim.ok) throw new Error("claim failed");
    completeInitLinkToken(initTok, claim.claimId);

    const removed = invalidateInitLinkTokensForSession(baseParams.compositeKey, initTok);
    expect(removed).toBe(1);
    expect(validateInitLinkToken(initTok)).toEqual({ ok: false, reason: "consumed" });
    expect(validateInitLinkToken(rebindTok)).toEqual({ ok: false, reason: "not_found" });
  });

  it("builds encoded hub URL and notices with optional fallback prefix", () => {
    const url = buildInitLinkUrl("http://hub:8125/", "http://proxy:8096", "tok123");
    expect(url).toBe("http://hub:8125/#/session-init?proxy=http%3A%2F%2Fproxy%3A8096&token=tok123");

    const initNotice = buildInitLinkNotice(url, "init", 15, "默认 Agent 已失效");
    expect(initNotice).toContain("ℹ️ 默认 Agent 已失效");
    expect(initNotice).toContain("TencentDB Agent Memory");
    expect(initNotice).toContain("15 分钟");
    expect(initNotice.startsWith("\n")).toBe(false);

    const rebindNotice = buildInitLinkNotice(url, "rebind", 10);
    expect(rebindNotice).toContain("mem:session-reset");
    expect(rebindNotice).toContain(url);
  });
});

// ── 2. Headless protocol detectors & config validation ──────────────────────

describe("headless detection and initLink config validation", () => {
  it("distinguishes dsh/hermes headless across OpenAI, Anthropic, and compact requests", () => {
    const openaiBash = [{ type: "function", function: { name: "bash" } }];
    const openaiDshAsk = [...openaiBash, { type: "function", function: { name: "ask_user_question" } }];
    const anthropicBash = [{ name: "bash" }];
    const anthropicClarify = [...anthropicBash, { name: "clarify" }];

    expect(isDshHeadless("dsh", { tools: openaiBash })).toBe(true);
    expect(isDshHeadless("dsh", { tools: anthropicBash })).toBe(true);
    expect(isDshHeadless("dsh", { tools: openaiDshAsk })).toBe(false);
    expect(isDshHeadless("dsh", { tools: [] })).toBe(false);
    // Compaction header must never be misclassified as headless user turn.
    expect(isDshHeadless("dsh", { tools: anthropicBash }, { "x-deepseek-harness-compact": "1" })).toBe(false);

    expect(isHermesHeadless("hermes", { tools: anthropicBash })).toBe(true);
    expect(isHermesHeadless("hermes", {})).toBe(true);
    expect(isHermesHeadless("hermes", { tools: anthropicClarify })).toBe(false);
    expect(isHermesHeadless("pi", {})).toBe(false);
  });

  it("validates http/https schemes for hubOrigin and proxyOrigin in buildConfig", () => {
    const dir = mkdtempSync(join(tmpdir(), "init-link-cfg-"));
    try {
      const validFile = join(dir, "valid.yaml");
      writeFileSync(
        validFile,
        "sessionInit:\n  initLink:\n    hubOrigin: 'https://hub.example.com/'\n    proxyOrigin: 'https://proxy.example.com/'\n    ttlMinutes: 120\n",
      );
      const cfg = buildConfig({ configFile: validFile });
      expect(cfg.sessionInit.initLink).toEqual({
        hubOrigin: "https://hub.example.com",
        proxyOrigin: "https://proxy.example.com",
        ttlMinutes: 60,
      });

      const badScheme = join(dir, "bad-scheme.yaml");
      writeFileSync(badScheme, "sessionInit:\n  initLink:\n    hubOrigin: 'javascript:alert(1)'\n");
      expect(() => buildConfig({ configFile: badScheme })).toThrow(/http or https/);

      const badProxy = join(dir, "bad-proxy.yaml");
      writeFileSync(
        badProxy,
        "sessionInit:\n  initLink:\n    hubOrigin: 'https://hub.example.com'\n    proxyOrigin: 'not-a-url'\n",
      );
      expect(() => buildConfig({ configFile: badProxy })).toThrow(/proxyOrigin is not a valid URL/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── 3. Routes: atomic claim concurrency, ownership, status codes & rebind ───

describe("init-link routes", () => {
  beforeEach(() => {
    __resetInitLinkStoreForTests();
  });

  function makeRouteApp(opts: {
    store: SessionStore;
    fetchTeams?: () => Promise<{ teams: TeamOption[] }>;
    prewarm?: ReturnType<typeof vi.fn>;
    archiveOldBuffer?: ReturnType<typeof vi.fn>;
  }): Hono {
    const app = new Hono();
    const config = {
      ...DEFAULT_CONFIG,
      sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: true },
      coreSkill: { ...DEFAULT_CONFIG.coreSkill, serviceId: "sp1" },
    } as ProxyConfig;
    const client = {
      getAgent: async (id: string) => ({ agent_id: id, name: `Name(${id})` }),
      getTask: async (id: string) => ({ task_id: id, title: `Task(${id})` }),
    } as unknown as MetadataClient;
    registerSessionInitLinkRoutes(app, config, {
      store: opts.store,
      fetchTeams: opts.fetchTeams ?? (async () => ({ teams: routeTeams })),
      createClient: () => client,
      prewarm: opts.prewarm as any,
      archiveOldBuffer: opts.archiveOldBuffer as any,
    });
    return app;
  }

  it("returns no-store candidates on GET, enforces atomic claim on concurrent POST, and returns 410 consumed on replay", async () => {
    const store = new SessionStore();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let fetchCalls = 0;
    const prewarm = vi.fn(async () => ({ cachedHookIds: [], skipped: [], durationMs: 0 }));

    const app = makeRouteApp({
      store,
      prewarm,
      fetchTeams: async () => {
        fetchCalls++;
        if (fetchCalls === 2) {
          markFetchEntered();
          await fetchGate; // hold first POST deterministically in flight
        }
        return { teams: routeTeams };
      },
    });

    const { record } = createOrReusePendingToken(baseParams);
    createOrReusePendingToken({ ...baseParams, purpose: "rebind" });

    // GET succeeds without consuming token.
    const getResp = await app.request(`/v3/session/init-link/${record.token}`);
    expect(getResp.status).toBe(200);
    expect(getResp.headers.get("cache-control")).toBe("no-store");
    expect((await getResp.json()).teams).toEqual(routeTeams);
    expect(fetchCalls).toBe(1);

    // Concurrent double POST: wait until post1 is actively suspended in fetchTeams,
    // then confirm post2 immediately gets 409 without invoking fetchTeams again.
    const post1 = app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team_id: "team-1", agent_id: "agent-1", task_id: "task-1" }),
    });
    await fetchEntered;
    const post2 = await app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-1" }),
    });
    expect(post2.status).toBe(409);
    expect(await post2.json()).toEqual({ error: "invalid_token", reason: "processing" });
    expect(fetchCalls).toBe(2);

    releaseFetch();
    const res1 = await post1;
    expect(res1.status).toBe(200);
    expect(res1.headers.get("cache-control")).toBe("no-store");
    expect(store.get(baseParams.compositeKey)?.sessionInfo?.agent_id).toBe("agent-1");
    expect(store.get(baseParams.compositeKey)?.resetFlow).toBe(false);
    expect(prewarm).toHaveBeenCalledWith(expect.anything(), expect.anything(), { clearBefore: false });

    // Repeat GET and POST on the consumed token return 410 consumed (not 404).
    const replayGet = await app.request(`/v3/session/init-link/${record.token}`);
    expect(replayGet.status).toBe(410);
    expect(await replayGet.json()).toEqual({ error: "invalid_token", reason: "consumed" });

    const replayPost = await app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-1" }),
    });
    expect(replayPost.status).toBe(410);
    expect(await replayPost.json()).toEqual({ error: "invalid_token", reason: "consumed" });
  });

  it("releases claim on 403 ownership mismatch and clears cache + archives old buffer on rebind", async () => {
    const store = new SessionStore();
    const prevState: SessionInitState = {
      status: "initialized",
      keyId: baseParams.sessionId,
      startedAt: Date.now() - 1000,
      attemptCount: 0,
      userId: baseParams.userId,
      resetFlow: true,
      sessionInfo: {
        session_id: baseParams.sessionId,
        team_id: "team-1",
        agent_id: "agent-1",
        user_id: baseParams.userId,
        space_id: "sp1",
      },
    };
    await store.set(baseParams.compositeKey, prevState);

    const prewarm = vi.fn(async () => ({ cachedHookIds: [], skipped: [], durationMs: 0 }));
    const archiveOldBuffer = vi.fn();
    const app = makeRouteApp({ store, prewarm, archiveOldBuffer });

    const { record } = createOrReusePendingToken({ ...baseParams, purpose: "rebind" });

    // Mismatched team_id -> 403, token released back to pending.
    const badTeam = await app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team_id: "team-2", agent_id: "agent-1" }),
    });
    expect(badTeam.status).toBe(403);
    expect(validateInitLinkToken(record.token).ok).toBe(true);

    // Mismatched task_id -> 403, token still pending.
    const badTask = await app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-1", task_id: "task-other" }),
    });
    expect(badTask.status).toBe(403);
    expect(validateInitLinkToken(record.token).ok).toBe(true);

    // Valid rebind to agent-2 archives old buffer, clears old cache, and clears resetFlow.
    const okResp = await app.request(`/v3/session/init-link/${record.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-2", task_id: "task-1" }),
    });
    expect(okResp.status).toBe(200);
    expect(archiveOldBuffer).toHaveBeenCalledTimes(1);
    expect(archiveOldBuffer.mock.calls[0][0].sessionInfo.agent_id).toBe("agent-1");
    expect(prewarm).toHaveBeenCalledWith(expect.anything(), expect.anything(), { clearBefore: true });
    expect(store.get(baseParams.compositeKey)?.sessionInfo?.agent_id).toBe("agent-2");
    expect(store.get(baseParams.compositeKey)?.resetFlow).toBe(false);
  });

  it("handles 400/404/410/502 errors cleanly and releases claim when candidate load fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
    try {
      let shouldFailFetch = true;
      const app = makeRouteApp({
        store: new SessionStore(),
        fetchTeams: async () => {
          if (shouldFailFetch) throw new Error("kernel down");
          return { teams: routeTeams };
        },
      });

      // Unknown token -> 404 not_found on GET and POST.
      const unknownGet = await app.request("/v3/session/init-link/unknown");
      expect(unknownGet.status).toBe(404);
      expect(await unknownGet.json()).toEqual({ error: "invalid_token", reason: "not_found" });
      const unknownPost = await app.request("/v3/session/init-link/unknown", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: "agent-1" }),
      });
      expect(unknownPost.status).toBe(404);
      expect(await unknownPost.json()).toEqual({ error: "invalid_token", reason: "not_found" });

      const { record } = createOrReusePendingToken({ ...baseParams, ttlMinutes: 2 });

      // Malformed JSON and missing agent_id -> 400 without consuming token.
      const badJson = await app.request(`/v3/session/init-link/${record.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      });
      expect(badJson.status).toBe(400);
      const noAgent = await app.request(`/v3/session/init-link/${record.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task_id: "task-1" }),
      });
      expect(noAgent.status).toBe(400);
      expect(validateInitLinkToken(record.token).ok).toBe(true);

      // Candidate load failure -> 502 and claim released back to pending.
      const fail502 = await app.request(`/v3/session/init-link/${record.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: "agent-1" }),
      });
      expect(fail502.status).toBe(502);
      expect(validateInitLinkToken(record.token).ok).toBe(true);

      // Expired token -> 410 expired on GET and POST.
      shouldFailFetch = false;
      vi.advanceTimersByTime(3 * 60_000);
      const expGet = await app.request(`/v3/session/init-link/${record.token}`);
      expect(expGet.status).toBe(410);
      expect(await expGet.json()).toEqual({ error: "invalid_token", reason: "expired" });
      const expPost = await app.request(`/v3/session/init-link/${record.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: "agent-1" }),
      });
      expect(expPost.status).toBe(410);
      expect(await expPost.json()).toEqual({ error: "invalid_token", reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never leaves a zombie pending token if the 60s processing lease lapses mid-registration", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
    try {
      const store = new SessionStore();
      let releaseSlowReg!: () => void;
      const slowRegGate = new Promise<void>((resolve) => {
        releaseSlowReg = resolve;
      });
      let markRegStarted!: () => void;
      const regStarted = new Promise<void>((resolve) => {
        markRegStarted = resolve;
      });

      const app = new Hono();
      const config = {
        ...DEFAULT_CONFIG,
        sessionInit: { ...DEFAULT_CONFIG.sessionInit, enabled: true },
        coreSkill: { ...DEFAULT_CONFIG.coreSkill, serviceId: "sp1" },
      } as ProxyConfig;
      const slowClient = {
        getAgent: async (id: string) => {
          markRegStarted();
          await slowRegGate;
          return { agent_id: id, name: `Name(${id})` };
        },
        getTask: async (id: string) => ({ task_id: id, title: `Task(${id})` }),
      } as unknown as MetadataClient;
      registerSessionInitLinkRoutes(app, config, {
        store,
        fetchTeams: async () => ({ teams: routeTeams }),
        createClient: () => slowClient,
      });

      const { record } = createOrReusePendingToken({ ...baseParams, ttlMinutes: 10 });
      const submitPromise = app.request(`/v3/session/init-link/${record.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent_id: "agent-1", task_id: "task-1" }),
      });
      await regStarted;

      // 65s pass during slow kernel getAgent; an unrelated GET refreshes the expired lease back to pending.
      vi.advanceTimersByTime(65_000);
      expect(validateInitLinkToken(record.token).ok).toBe(true);

      // Slow registration now finishes and succeeds -> token MUST NOT survive as a reusable pending token.
      releaseSlowReg();
      const res = await submitPromise;
      expect(res.status).toBe(200);
      expect(store.get(baseParams.compositeKey)?.sessionInfo?.agent_id).toBe("agent-1");
      expect(validateInitLinkToken(record.token).ok).toBe(false);
      expect(__initLinkStoreSizeForTests()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── 4. Full Hono createApp() E2E across OpenAI & Anthropic runners ──────────

function makeTestProxyConfig(initLink?: ProxyConfig["sessionInit"]["initLink"]): ProxyConfig {
  return {
    ...DEFAULT_CONFIG,
    upstream: { url: "http://mock-upstream.test", apiKey: "sk-upstream", agents: {} },
    opik: { ...DEFAULT_CONFIG.opik, enabled: false },
    langfuse: { ...DEFAULT_CONFIG.langfuse, enabled: false },
    clickhouse: { ...DEFAULT_CONFIG.clickhouse, enabled: false },
    redis: { ...DEFAULT_CONFIG.redis, enabled: false },
    storage: { ...DEFAULT_CONFIG.storage, enabled: false },
    costGuard: { ...DEFAULT_CONFIG.costGuard, enabled: false, anthropicUpstream: undefined },
    creditPricing: { models: [] },
    injection: { ...DEFAULT_CONFIG.injection, enabled: false },
    extraction: { ...DEFAULT_CONFIG.extraction, enabled: false },
    tdai: { ...DEFAULT_CONFIG.tdai, enabled: false },
    auth: { ...DEFAULT_CONFIG.auth, enabled: false },
    coreSkill: {
      endpoint: "http://mock-core.test",
      serviceToken: "svc-token",
      serviceId: "sp1",
      timeoutMs: 5000,
    },
    sessionInit: {
      ...DEFAULT_CONFIG.sessionInit,
      enabled: true,
      debugForceUserId: "u1",
      initLink,
    },
  };
}

function extractLinkToken(text: string): string {
  const m = text.match(/token=([0-9a-f]{64})/);
  if (!m) throw new Error(`Expected init-link token in response, got: ${text}`);
  return m[1];
}

describe("Hono createApp() end-to-end headless web-link flows", () => {
  let upstreamBodies: Array<{ url: string; body: Record<string, unknown> }>;
  let coreCalls: string[];
  let userDefaultResponse: Record<string, unknown> | null;
  let agentsEmpty: boolean;
  let savedAccessKeysEnv: string | undefined;
  let tempDir: string | null = null;

  beforeEach(() => {
    __resetInitLinkStoreForTests();
    __resetSessionStoreForTests();
    upstreamBodies = [];
    coreCalls = [];
    userDefaultResponse = null;
    agentsEmpty = false;
    savedAccessKeysEnv = process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
    delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("http://mock-core.test")) {
          coreCalls.push(url);
          if (url.includes("/user-session-default/get")) {
            return Response.json({ code: 0, data: userDefaultResponse });
          }
          if (url.includes("/team/list")) {
            return Response.json({
              code: 0,
              data: { items: [{ team_id: "team-1", name: "Team One" }], total: 1 },
            });
          }
          if (url.includes("/agent/list")) {
            return Response.json({
              code: 0,
              data: agentsEmpty
                ? { items: [], total: 0 }
                : {
                    items: [
                      { agent_id: "agent-1", name: "Agent One", description: "First agent", status: "active", owner_user_id: "u1" },
                      { agent_id: "agent-2", name: "Agent Two", description: "Second agent", status: "active", owner_user_id: "u1" },
                    ],
                    total: 2,
                  },
            });
          }
          if (url.includes("/task/list")) {
            return Response.json({
              code: 0,
              data: { items: [{ task_id: "task-1", title: "Task One" }], total: 1 },
            });
          }
          if (url.includes("/agent/get")) {
            const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
            const id = reqBody.agent_id ?? "agent-1";
            return Response.json({
              code: 0,
              data: { agent_id: id, name: id === "agent-2" ? "Agent Two" : "Agent One", prompt: `Prompt for ${id}` },
            });
          }
          if (url.includes("/task/get")) {
            return Response.json({
              code: 0,
              data: { task_id: "task-1", title: "Task One", description: "Task desc" },
            });
          }
          return Response.json({ code: 0, data: {} });
        }

        if (url.startsWith("http://mock-upstream.test")) {
          const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          upstreamBodies.push({ url, body: parsed });
          if (url.includes("/v1/messages")) {
            return Response.json({
              id: "msg_up_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4",
              content: [{ type: "text", text: "upstream-anthropic-ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 5 },
            });
          }
          return Response.json({
            id: "chatcmpl_up_1",
            object: "chat.completion",
            created: 1700000000,
            model: "deepseek-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "upstream-openai-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }

        return Response.json({ ok: true });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedAccessKeysEnv === undefined) {
      delete process.env.TDAI_PROXY_ACCESS_KEYS_FILE;
    } else {
      process.env.TDAI_PROXY_ACCESS_KEYS_FILE = savedAccessKeysEnv;
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("runs full OpenAI dsh-headless init -> CORS + AccessKey browser bind -> recover -> mem:session-reset rebind", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "init-link-ak-"));
    const akFile = join(tempDir, "keys.txt");
    writeFileSync(akFile, "ak-proxy-secret\n");
    process.env.TDAI_PROXY_ACCESS_KEYS_FILE = akFile;

    const app = createApp(
      makeTestProxyConfig({
        hubOrigin: "https://hub.example.com",
        proxyOrigin: "https://proxy.example.com",
        ttlMinutes: 15,
      }),
    );

    // Other endpoints AND multi-segment smuggling under /v3/session/init-link/ still enforce 401.
    const blockedModels = await app.request("http://proxy.local/dsh/sp1/v1/models");
    expect(blockedModels.status).toBe(401);
    const smuggledCatchAll = await app.request("http://proxy.local/v3/session/init-link/foo/bar", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(smuggledCatchAll.status).toBe(401);
    expect(upstreamBodies).toHaveLength(0);

    const dshBody = (content: string) => ({
      model: "deepseek-chat",
      stream: false,
      tools: [{ type: "function", function: { name: "bash" } }],
      messages: [{ role: "user", content }],
    });
    const dshHeaders = {
      authorization: "Bearer ak-proxy-secret",
      "content-type": "application/json",
      "x-deepseek-harness-session-id": "dsh-sess-1",
    };

    // Turn 1: unbound dsh headless -> intercepted with init link, zero upstream calls.
    const t1 = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("hello headless")),
    });
    expect(t1.status).toBe(200);
    const t1Json = await t1.json();
    const linkText = t1Json.choices[0].message.content as string;
    expect(linkText).toContain("https://hub.example.com/#/session-init?proxy=https%3A%2F%2Fproxy.example.com&token=");
    expect(upstreamBodies).toHaveLength(0);
    const token = extractLinkToken(linkText);

    // OpenAI stream: true reuses the same pending token and emits valid SSE ending in [DONE].
    const t1Stream = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify({ ...dshBody("hello stream"), stream: true }),
    });
    expect(t1Stream.status).toBe(200);
    expect(t1Stream.headers.get("content-type")).toContain("text/event-stream");
    const t1Sse = await t1Stream.text();
    expect(t1Sse).toContain(`token=${token}`);
    expect(t1Sse.endsWith("data: [DONE]\n\n")).toBe(true);
    expect(upstreamBodies).toHaveLength(0);

    // Browser CORS preflight (no access key!) succeeds for configured hubOrigin only.
    const preflightOk = await app.request(`http://proxy.local/v3/session/init-link/${token}`, {
      method: "OPTIONS",
      headers: {
        origin: "https://hub.example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://hub.example.com");
    expect(preflightOk.headers.get("access-control-allow-headers")).toBe("Content-Type");

    const preflightEvil = await app.request(`http://proxy.local/v3/session/init-link/${token}`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example.com" },
    });
    expect(preflightEvil.headers.get("access-control-allow-origin")).toBeNull();

    // Browser GET + POST without proxy access key succeeds via capability token.
    const getRes = await app.request(`http://proxy.local/v3/session/init-link/${token}`, {
      headers: { origin: "https://hub.example.com" },
    });
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).teams[0].agents).toHaveLength(2);

    const postRes = await app.request(`http://proxy.local/v3/session/init-link/${token}`, {
      method: "POST",
      headers: { origin: "https://hub.example.com", "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-1", task_id: "task-1" }),
    });
    expect(postRes.status).toBe(200);

    // Turn 2: next dsh headless request recovers binding and forwards with <session_context>.
    const t2 = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("run tests")),
    });
    expect(t2.status).toBe(200);
    expect(upstreamBodies).toHaveLength(1);
    expect(JSON.stringify(upstreamBodies[0].body.messages)).toContain("Prompt for agent-1");

    // Bound dsh headless unlocks mem: commands (intercepted locally, 0 upstream calls).
    const helpRes = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("mem:help")),
    });
    expect(helpRes.status).toBe(200);
    expect((await helpRes.json()).choices[0].message.content).toContain("mem:");
    expect(upstreamBodies).toHaveLength(1);

    // Turn 3: mem:session-reset under dsh headless returns a rebind link without clearing binding.
    const t3 = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("mem:session-reset")),
    });
    expect(t3.status).toBe(200);
    const t3Text = (await t3.json()).choices[0].message.content as string;
    expect(t3Text).toContain("mem:session-reset");
    const rebindToken = extractLinkToken(t3Text);

    // Ignoring the rebind link keeps the existing Agent One binding intact on subsequent turns.
    const t3Keep = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("still using agent 1")),
    });
    expect(t3Keep.status).toBe(200);
    expect(upstreamBodies).toHaveLength(2);
    expect(JSON.stringify(upstreamBodies[1].body.messages)).toContain("Prompt for agent-1");

    // Browser completes rebind to agent-2 -> Turn 4 injects Agent Two context.
    const rebindPost = await app.request(`http://proxy.local/v3/session/init-link/${rebindToken}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-2" }),
    });
    expect(rebindPost.status).toBe(200);

    const t4 = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: dshHeaders,
      body: JSON.stringify(dshBody("after rebind")),
    });
    expect(t4.status).toBe(200);
    expect(upstreamBodies).toHaveLength(3);
    expect(JSON.stringify(upstreamBodies[2].body.messages)).toContain("Prompt for agent-2");
  });

  it("handles Anthropic dsh v0.2+ SSE tail fix, compact passthrough, and Hermes default/fallback/bind flows", async () => {
    const app = createApp(
      makeTestProxyConfig({
        hubOrigin: "http://127.0.0.1:8125",
      }),
    );

    // 1. dsh v0.2+ Anthropic streaming headless -> SSE ends with \n\n (stageResponseTailFix) & includes thinking block.
    const dshAnthropic = await app.request("http://proxy.local:8096/dsh/sp1/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": "sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-v2-sess",
      },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        stream: true,
        thinking: { type: "enabled", budget_tokens: 1024 },
        tools: [{ name: "bash" }],
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    });
    expect(dshAnthropic.status).toBe(200);
    const sseText = await dshAnthropic.text();
    // Exact terminal boundary proves stageResponseTailFix appended 1 newline (not 0 and not double-wrapped).
    expect(sseText.endsWith('data: {"type":"message_stop"}\n\n')).toBe(true);
    expect(sseText).toContain('"type":"thinking"');
    expect(sseText).toContain("http://127.0.0.1:8125/#/session-init?proxy=http%3A%2F%2Fproxy.local%3A8096&token=");
    expect(upstreamBodies).toHaveLength(0);

    // 1b. dsh v0.2+ Anthropic streaming mem:session-reset also receives exact single tail-fix (\n\n, no double-wrap).
    const dshAnthropicReset = await app.request("http://proxy.local:8096/dsh/sp1/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": "sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-v2-sess",
      },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        stream: true,
        thinking: { type: "enabled", budget_tokens: 1024 },
        tools: [{ name: "bash" }],
        messages: [{ role: "user", content: [{ type: "text", text: "mem:session-reset" }] }],
      }),
    });
    expect(dshAnthropicReset.status).toBe(200);
    const resetSse = await dshAnthropicReset.text();
    expect(resetSse.endsWith('data: {"type":"message_stop"}\n\n')).toBe(true);
    expect(resetSse).toContain('"type":"thinking"');
    expect(resetSse).toContain("mem:session-reset");
    expect(extractLinkToken(resetSse)).toHaveLength(64);
    expect(upstreamBodies).toHaveLength(0);

    // 2. dsh v0.2+ compaction request (x-deepseek-harness-compact: 1) passes through untouched.
    const dshCompact = await app.request("http://proxy.local:8096/dsh/sp1/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": "sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-v2-sess",
        "x-deepseek-harness-compact": "1",
      },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        stream: false,
        tools: [{ name: "bash" }],
        messages: [{ role: "user", content: [{ type: "text", text: "compact me" }] }],
      }),
    });
    expect(dshCompact.status).toBe(200);
    expect(upstreamBodies).toHaveLength(1);

    // 3. Hermes headless with stale userSessionDefault -> init link includes default-fallback reason, then binds to Anthropic system.
    userDefaultResponse = { team_id: "team-1", agent_id: "deleted-agent" };
    const hermesHeaders = {
      "x-api-key": "sk-mem-hermes",
      "content-type": "application/json",
      "x-conversation-id": "hermes-conv-1",
    };
    const h1 = await app.request("http://proxy.local:8096/hermes/sp1/v1/messages", {
      method: "POST",
      headers: hermesHeaders,
      body: JSON.stringify({
        model: "claude-sonnet-4",
        stream: false,
        tools: [{ name: "terminal" }],
        messages: [{ role: "user", content: "hello hermes" }],
      }),
    });
    const h1Json = await h1.json();
    const h1Text = h1Json.content.find((b: any) => b.type === "text").text as string;
    expect(h1Text).toContain("你设置的默认 Agent 已不可访问");
    const hToken = extractLinkToken(h1Text);

    const hBind = await app.request(`http://proxy.local:8096/v3/session/init-link/${hToken}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent_id: "agent-1" }),
    });
    expect(hBind.status).toBe(200);

    const h2 = await app.request("http://proxy.local:8096/hermes/sp1/v1/messages", {
      method: "POST",
      headers: hermesHeaders,
      body: JSON.stringify({
        model: "claude-sonnet-4",
        stream: false,
        tools: [{ name: "terminal" }],
        messages: [{ role: "user", content: "follow up" }],
      }),
    });
    expect(h2.status).toBe(200);
    expect(upstreamBodies).toHaveLength(2);
    expect(JSON.stringify(upstreamBodies[1].body.system)).toContain("Prompt for agent-1");

    // 3b. Hermes headless Anthropic mem:session-reset returns a rebind link.
    const hReset = await app.request("http://proxy.local:8096/hermes/sp1/v1/messages", {
      method: "POST",
      headers: hermesHeaders,
      body: JSON.stringify({
        model: "claude-sonnet-4",
        stream: false,
        tools: [{ name: "terminal" }],
        messages: [{ role: "user", content: "mem:session-reset" }],
      }),
    });
    expect(hReset.status).toBe(200);
    const hResetText = (await hReset.json()).content.find((b: any) => b.type === "text").text as string;
    expect(hResetText).toContain("mem:session-reset");
    expect(extractLinkToken(hResetText)).toHaveLength(64);

    // 4. Hermes headless with valid userSessionDefault auto-binds directly (zero init link!).
    userDefaultResponse = { team_id: "team-1", agent_id: "agent-2", task_id: "task-1" };
    const hDefault = await app.request("http://proxy.local:8096/hermes/sp1/v1/messages", {
      method: "POST",
      headers: { ...hermesHeaders, "x-conversation-id": "hermes-conv-default" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        stream: false,
        tools: [{ name: "terminal" }],
        messages: [{ role: "user", content: "use my default" }],
      }),
    });
    expect(hDefault.status).toBe(200);
    expect(upstreamBodies).toHaveLength(3);
    const defaultState = getSessionStore().get("hermes:hermes-conv-default");
    expect(defaultState?.status).toBe("initialized");
    expect(defaultState?.bypassed).toBeFalsy();
    expect(defaultState?.presetSource).toBe("user_default");
    expect(defaultState?.sessionInfo?.agent_id).toBe("agent-2");

    // 5. Header-only pi client stays silent bypass even when initLink.hubOrigin is configured.
    userDefaultResponse = null;
    const piRes = await app.request("http://proxy.local:8096/pi/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-pi",
        "content-type": "application/json",
        "x-conversation-id": "pi-conv-1",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        messages: [{ role: "user", content: "hi from pi" }],
      }),
    });
    expect(piRes.status).toBe(200);
    expect(upstreamBodies).toHaveLength(4);
    expect(getSessionStore().get("pi:pi-conv-1")?.bypassed).toBe(true);

    // 6. When user has zero active agents, dsh headless bypasses cleanly instead of emitting an empty link.
    agentsEmpty = true;
    const noAgents = await app.request("http://proxy.local:8096/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-empty-agents",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "no agents here" }],
      }),
    });
    expect(noAgents.status).toBe(200);
    expect(upstreamBodies).toHaveLength(5);
    expect(getSessionStore().get("dsh:dsh-empty-agents")?.bypassed).toBe(true);
  });

  it("keeps dsh headless silent bypass with zero kernel calls when initLink is unconfigured", async () => {
    const app = createApp(makeTestProxyConfig(undefined));

    // Endpoint is not registered when initLink is unset.
    const unreg = await app.request("http://proxy.local/v3/session/init-link/anything");
    expect(unreg.status).toBe(404);

    // dsh headless passes straight through to upstream without hitting kernel metadata APIs.
    const res = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-off-1",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "passthrough" }],
      }),
    });
    expect(res.status).toBe(200);
    expect(upstreamBodies).toHaveLength(1);
    expect(coreCalls).toHaveLength(0);

    // Hermes headless mem:session-reset without initLink returns unsupported notice (never forwards to LLM).
    const hResetOff = await app.request("http://proxy.local/hermes/sp1/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": "sk-mem-hermes",
        "content-type": "application/json",
        "x-conversation-id": "hermes-off-1",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        stream: false,
        messages: [{ role: "user", content: "mem:session-reset" }],
      }),
    });
    expect(hResetOff.status).toBe(200);
    const hResetOffText = (await hResetOff.json()).content.find((b: any) => b.type === "text").text as string;
    expect(hResetOffText).toContain("mem:session-reset 不支持");
    expect(upstreamBodies).toHaveLength(1);
  });

  it("honors header presets without init link and degrades gracefully (no 500) when token store is full", async () => {
    const app = createApp(makeTestProxyConfig({ hubOrigin: "http://127.0.0.1:8125" }));

    // 1. Valid header preset on dsh headless binds directly -> forwards upstream (no init link).
    const presetRes = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-preset-1",
        "x-team-id": "team-1",
        "x-agent-id": "agent-1",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "preset hello" }],
      }),
    });
    expect(presetRes.status).toBe(200);
    expect(upstreamBodies).toHaveLength(1);
    expect(JSON.stringify(upstreamBodies[0].body.messages)).toContain("Prompt for agent-1");

    // 2. Saturate all 100 slots with active processing claims -> mint throws internally.
    for (let i = 0; i < 100; i++) {
      const { record } = createOrReusePendingToken({
        ...baseParams,
        sessionId: `sat-${i}`,
        compositeKey: `dsh:sat-${i}`,
      });
      claimInitLinkToken(record.token);
    }

    // Unbound init falls back gracefully to passthrough (200, never 500).
    const fullInit = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-full-init",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "hello when full" }],
      }),
    });
    expect(fullInit.status).toBe(200);
    expect(upstreamBodies).toHaveLength(2);
    // Must NOT persist permanent bypassed state so a subsequent turn can mint once capacity frees up.
    expect(getSessionStore().get("dsh:dsh-full-init")).toBeUndefined();
    expect(JSON.stringify(upstreamBodies[1].body.messages)).not.toContain("<session_context>");

    // mem:session-reset falls back gracefully to unsupported notice (200, never 500).
    const fullReset = await app.request("http://proxy.local/dsh/sp1/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer sk-mem-dsh",
        "content-type": "application/json",
        "x-deepseek-harness-session-id": "dsh-preset-1",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        tools: [{ type: "function", function: { name: "bash" } }],
        messages: [{ role: "user", content: "mem:session-reset" }],
      }),
    });
    expect(fullReset.status).toBe(200);
    const resetText = (await fullReset.json()).choices[0].message.content as string;
    expect(resetText).toContain("不支持 dsh headless 模式");
  });
});
