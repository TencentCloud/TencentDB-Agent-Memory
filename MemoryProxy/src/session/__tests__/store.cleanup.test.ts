/**
 * SessionStore idle eviction — `cleanup()` must release *terminal* (initialized)
 * L1 entries once they go idle, without touching the durable L2a row / L2b
 * binding, while keeping the existing pending-TTL behaviour intact.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SessionStore, type SessionIdentity } from "../store.js";
import type { SessionInitState } from "../types.js";
import type { SessionRepo } from "../../db/sessionRepo.js";
import type { BindingRepo } from "../../db/binding-repo.js";

const TTL_MS = 30 * 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function makeRepo() {
  return {
    upsert: vi.fn().mockResolvedValue(undefined),
    deleteBySessionId: vi.fn(),
    getBySessionId: vi.fn().mockResolvedValue(null),
    loadAllInitialized: vi.fn().mockResolvedValue([]),
  };
}

function makeBindingRepo() {
  return {
    putBinding: vi.fn().mockResolvedValue(undefined),
    getBinding: vi.fn().mockResolvedValue(null),
    deleteBinding: vi.fn().mockResolvedValue(undefined),
    touchLastSeen: vi.fn().mockResolvedValue(undefined),
  };
}

const identity: SessionIdentity = {
  userId: "user-1",
  agentSource: "codebuddy",
  sessionId: "sess-1",
  spaceId: "space-1",
};

function initializedState(keyId: string): SessionInitState {
  return {
    status: "initialized",
    keyId,
    startedAt: Date.now(),
    attemptCount: 0,
    userId: "user-1",
    sessionInfo: {
      session_id: "sess-1",
      team_id: "team-1",
      agent_id: "agent-1",
      task_id: "task-1",
      user_id: "user-1",
      space_id: "space-1",
    },
    agentDetail: null,
    taskDetail: null,
  };
}

function pendingState(keyId: string): SessionInitState {
  return {
    status: "pending_team_select",
    keyId,
    startedAt: Date.now(),
    attemptCount: 0,
    userId: "user-1",
    cachedTeams: [],
  };
}

describe("SessionStore idle eviction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops an idle initialized entry from L1 but keeps L2a / L2b", async () => {
    const repo = makeRepo();
    const bindingRepo = makeBindingRepo();
    const store = new SessionStore(TTL_MS, repo as never, bindingRepo as never, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, initializedState(key));
    expect(store.get(key)).toBeDefined();

    vi.advanceTimersByTime(IDLE_MS + MINUTE);
    store.cleanup();

    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();
    // The durable layers must survive — they are what the next turn recovers from.
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
    expect(bindingRepo.deleteBinding).not.toHaveBeenCalled();
  });

  it("re-promotes an evicted initialized entry from L2a with identity restored", async () => {
    const repo = makeRepo();
    const persisted = initializedState("codebuddy:sess-1");
    repo.getBySessionId.mockResolvedValue(persisted);
    const bindingRepo = makeBindingRepo();
    const store = new SessionStore(TTL_MS, repo as never, bindingRepo as never, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, persisted);

    vi.advanceTimersByTime(IDLE_MS + MINUTE);
    store.cleanup();
    expect(store.get(key)).toBeUndefined();
    expect(store.getBoundIdentity(key)).toBeUndefined();

    // The invariant the change relies on: after eviction the durable L2a row
    // can still restore the state and re-bind the identity. This would also
    // pass if cleanup() had wrongly deleted the row — that is why the next
    // turn's recovery is asserted explicitly, not just the absence of deletes.
    const recovered = await store.getOrRecover(key, identity, {});
    expect(recovered?.status).toBe("initialized");
    expect(recovered?.sessionInfo?.agent_id).toBe("agent-1");
    expect(store.getBoundIdentity(key)).toEqual(identity);
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it("drops orphan bind-only keys whose side maps outlive their state", async () => {
    const store = new SessionStore(TTL_MS, makeRepo() as never, makeBindingRepo() as never, IDLE_MS);
    const orphan = "codebuddy:orphan";
    // bind() without a following set() — the caller bailed out before init.
    store.bind(orphan, identity);
    expect(store.getBoundIdentity(orphan)).toEqual(identity);

    // Before the grace window the orphan is kept (in-flight bind→set).
    vi.advanceTimersByTime(IDLE_MS - MINUTE);
    store.cleanup();
    expect(store.getBoundIdentity(orphan)).toEqual(identity);

    // Past the window it is reclaimed so the side maps cannot grow forever.
    vi.advanceTimersByTime(2 * MINUTE);
    store.cleanup();
    expect(store.getBoundIdentity(orphan)).toBeUndefined();
  });

  it("keeps the identity bound by getOrRecover while recovery is in flight", async () => {
    const repo = makeRepo();
    const bindingRepo = makeBindingRepo();
    const store = new SessionStore(TTL_MS, repo as never, bindingRepo as never, IDLE_MS);
    const key = "codebuddy:orphan";

    // A bind-only key that has already aged past the orphan grace window.
    store.bind(key, identity);
    vi.advanceTimersByTime(IDLE_MS + MINUTE);

    // Hold the L2a probe so the sweeper can interleave with the in-flight request.
    let resolveProbe!: (row: SessionInitState | null) => void;
    repo.getBySessionId.mockReturnValueOnce(
      new Promise<SessionInitState | null>((resolve) => {
        resolveProbe = resolve;
      }),
    );

    const recovering = store.getOrRecover(key, identity, {});
    store.cleanup(); // fires between bind and the awaited promote / set()
    resolveProbe(initializedState(key));
    await recovering;

    // Losing this identity makes set() silently degrade to L1-only (no L2a/L2b
    // write-through), so the recovered state would not be durable.
    expect(store.getBoundIdentity(key)).toEqual(identity);
    await store.set(key, initializedState(key));
    expect(repo.upsert).toHaveBeenCalled();
    expect(bindingRepo.putBinding).toHaveBeenCalled();
  });

  it("keeps an idle L1-only entry that has no durable copy to recover from", async () => {
    // No repo and no bindingRepo → this state exists only in L1. Evicting it
    // would discard live state permanently, so the sweeper must leave it.
    const store = new SessionStore(TTL_MS, undefined, undefined, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, initializedState(key));

    vi.advanceTimersByTime(2 * IDLE_MS);
    store.cleanup();

    expect(store.get(key)).toBeDefined();
  });

  it("keeps an initialized entry that is still being read", async () => {
    const store = new SessionStore(TTL_MS, makeRepo() as unknown as SessionRepo, makeBindingRepo() as unknown as BindingRepo, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, initializedState(key));

    vi.advanceTimersByTime(IDLE_MS - 10 * MINUTE);
    expect(store.get(key)).toBeDefined(); // refreshes lastAccess
    vi.advanceTimersByTime(20 * MINUTE);
    store.cleanup();

    expect(store.get(key)).toBeDefined();
  });

  it("does not apply the initialized idle window to pending entries", async () => {
    const store = new SessionStore(TTL_MS, makeRepo() as unknown as SessionRepo, makeBindingRepo() as unknown as BindingRepo, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, pendingState(key));

    vi.advanceTimersByTime(10 * MINUTE);
    store.cleanup();

    expect(store.get(key)).toBeDefined();
  });

  it("expires a pending entry past the ttl without deleting its L2a row", async () => {
    const repo = makeRepo();
    const store = new SessionStore(TTL_MS, repo as unknown as SessionRepo, makeBindingRepo() as unknown as BindingRepo, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, pendingState(key));

    vi.advanceTimersByTime(TTL_MS + MINUTE);
    store.cleanup();

    // Only the local L1 copy is dropped. The L2a row may hold a newer,
    // authoritative state written by another pod; its validity is decided by
    // probeL2a's zombie guard, not by this pod's stale L1 (#2182).
    expect(store.get(key)).toBeUndefined();
    expect(repo.deleteBySessionId).not.toHaveBeenCalled();
  });

  it("startAutoCleanup sweeps on the interval and stopAutoCleanup halts it", async () => {
    const store = new SessionStore(TTL_MS, makeRepo() as unknown as SessionRepo, makeBindingRepo() as unknown as BindingRepo, IDLE_MS);
    const key = "codebuddy:sess-1";
    store.bind(key, identity);
    await store.set(key, initializedState(key));

    store.startAutoCleanup(5 * MINUTE);
    store.startAutoCleanup(5 * MINUTE); // idempotent — one timer only

    vi.advanceTimersByTime(IDLE_MS + 5 * MINUTE);
    expect(store.get(key)).toBeUndefined();

    store.stopAutoCleanup();
    store.bind(key, identity);
    await store.set(key, initializedState(key));
    vi.advanceTimersByTime(2 * IDLE_MS);
    expect(store.get(key)).toBeDefined();
    store.stopAutoCleanup();
  });
});
