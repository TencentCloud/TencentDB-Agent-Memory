import { describe, expect, it, vi } from "vitest";
import { SessionStore, type SessionIdentity } from "../store.js";

const identity: SessionIdentity = {
  userId: "user-1",
  agentSource: "claude-code",
  sessionId: "session-1",
};

const keyId = `${identity.agentSource}:${identity.sessionId}`;

// L1 pending entries are considered expired once they are older than the TTL,
// while L2a rows are validated against the same TTL. Keep the TTL comfortably
// above the test runtime and the stale timestamps far beyond it, so the two
// sides never depend on wall-clock jitter.
const TTL_MS = 60_000;
const STALE_MS = 120_000;

function makeRepo(row: unknown) {
  return {
    getBySessionId: vi.fn(async () => row),
    deleteBySessionId: vi.fn(async () => {}),
    upsert: vi.fn(async () => {}),
    loadAllInitialized: vi.fn(async () => []),
  } as any;
}

function makeInitializedRow(): any {
  return {
    status: "initialized",
    keyId,
    startedAt: Date.now() - 60 * 60 * 1000,
    attemptCount: 0,
    sessionInfo: {
      session_id: identity.sessionId,
      user_id: identity.userId,
      team_id: "team-1",
      agent_id: "agent-1",
      task_id: "task-1",
      created_at: new Date().toISOString(),
    },
    agentDetail: null,
    taskDetail: null,
  };
}

function makePendingState(startedAt: number, status = "pending_team_select"): any {
  return {
    status,
    keyId,
    startedAt,
    attemptCount: 1,
    cachedTeams: [],
  };
}

describe("SessionStore L1 expiry vs L2a authority", () => {
  it("does not delete an initialized L2a row when a stale pending L1 entry expires", async () => {
    const repo = makeRepo(makeInitializedRow());
    const store = new SessionStore(TTL_MS, repo);

    store.bind(keyId, identity);
    await store.set(keyId, makePendingState(Date.now() - STALE_MS));
    repo.deleteBySessionId.mockClear();

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered?.status).toBe("initialized");
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it("still drops an expired pending L2a row", async () => {
    const repo = makeRepo(makePendingState(Date.now() - STALE_MS));
    const store = new SessionStore(TTL_MS, repo);

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered).toBeUndefined();
    expect(repo.deleteBySessionId).toHaveBeenCalledTimes(1);
  });

  it("keeps a fresh pending L2a row advanced by another pod", async () => {
    const repo = makeRepo(makePendingState(Date.now()));
    const store = new SessionStore(TTL_MS, repo);

    // L1 holds the older stage, L2a the newer one: the stale L1 entry must not
    // decide which status the caller sees.
    store.bind(keyId, identity);
    await store.set(keyId, makePendingState(Date.now() - STALE_MS, "pending_asset_confirm"));
    repo.deleteBySessionId.mockClear();

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered?.status).toBe("pending_team_select");
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it("cleanup() drops an expired L1 entry without touching L2a", async () => {
    const repo = makeRepo(makePendingState(Date.now() - STALE_MS));
    const store = new SessionStore(TTL_MS, repo);

    store.bind(keyId, identity);
    await store.set(keyId, makePendingState(Date.now() - STALE_MS));
    repo.deleteBySessionId.mockClear();

    store.cleanup();

    expect(store.get(keyId)).toBeUndefined();
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });
});
