import { describe, expect, it, vi } from "vitest";
import { SessionStore, type SessionIdentity } from "../store.js";

const identity: SessionIdentity = {
  userId: "user-1",
  agentSource: "claude-code",
  sessionId: "session-1",
};

const keyId = `${identity.agentSource}:${identity.sessionId}`;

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

function makePendingState(startedAt: number): any {
  return {
    status: "pending_team_select",
    keyId,
    startedAt,
    attemptCount: 1,
    cachedTeams: [],
  };
}

describe("SessionStore L1 expiry vs L2a authority", () => {
  it("does not delete an initialized L2a row when a stale pending L1 entry expires", async () => {
    const repo = makeRepo(makeInitializedRow());
    const store = new SessionStore(1, repo);

    store.bind(keyId, identity);
    await store.set(keyId, makePendingState(Date.now() - 60 * 1000));
    repo.deleteBySessionId.mockClear();

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered?.status).toBe("initialized");
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it("still drops an expired pending L2a row", async () => {
    const repo = makeRepo(makePendingState(Date.now() - 60 * 1000));
    const store = new SessionStore(1, repo);

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered).toBeUndefined();
    expect(repo.deleteBySessionId).toHaveBeenCalledTimes(1);
  });

  it("keeps a fresh pending L2a row advanced by another pod", async () => {
    const repo = makeRepo(makePendingState(Date.now()));
    const store = new SessionStore(1, repo);

    store.bind(keyId, identity);
    await store.set(keyId, makePendingState(Date.now() - 60 * 1000));
    repo.deleteBySessionId.mockClear();

    const recovered = await store.getOrRecover(keyId, identity, {});

    expect(recovered?.status).toBe("pending_team_select");
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });
});
