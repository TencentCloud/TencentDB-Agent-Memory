/**
 * L1 identity isolation — a cached state must never be served to a different
 * (userId, spaceId) identity.
 *
 * L1 is keyed by `${agentSource}:${sessionKey}` only, while L2a/L2b are
 * namespaced by (spaceId, userId, agentSource, sessionId). The same
 * sessionKey can therefore point at two different identities (e.g. one
 * conversation id reused against two memory instances, or an API-key based
 * session fallback shared by several users). Before this fix the L1
 * fallback in `getOrRecover` and the session-init state machine
 * (`store.get`) happily served the first identity's agent/task/user_key to
 * the second one.
 */
import { describe, expect, it, vi } from "vitest";
import { SessionStore, type RecoveryContext, type SessionIdentity } from "../store.js";
import type { SessionBinding } from "../../db/binding-repo.js";
import type { SessionInitState } from "../types.js";

const KEY = "codebuddy:conv-1";

function initState(overrides: Partial<SessionInitState> = {}): SessionInitState {
  return {
    status: "initialized",
    keyId: KEY,
    startedAt: Date.now(),
    attemptCount: 0,
    bypassed: false,
    userId: "user-a",
    sessionInfo: {
      session_id: "conv-1",
      user_id: "user-a",
      team_id: "team-1",
      agent_id: "agent-a",
      task_id: "task-1",
      user_key: "sk-user-a",
      space_id: "space-a",
      created_at: new Date().toISOString(),
    },
    agentDetail: { id: "agent-a", name: "Agent A" },
    taskDetail: { id: "task-1", name: "Task 1" },
    ...overrides,
  };
}

const identityA: SessionIdentity = {
  userId: "user-a",
  agentSource: "codebuddy",
  sessionId: "conv-1",
  spaceId: "space-a",
};

describe("SessionStore L1 identity isolation", () => {
  it("serves the cached state to the owning identity", async () => {
    const store = new SessionStore();
    await store.set(KEY, initState());

    const recovered = await store.getOrRecover(KEY, identityA, {});

    expect(recovered?.status).toBe("initialized");
    expect(recovered?.sessionInfo?.agent_id).toBe("agent-a");
    expect(store.get(KEY)?.sessionInfo?.agent_id).toBe("agent-a");
  });

  it("does not serve an L1 state cached under another space", async () => {
    const store = new SessionStore();
    await store.set(KEY, initState());

    // Same user / agent / conversation id, different memory instance.
    const recovered = await store.getOrRecover(KEY, { ...identityA, spaceId: "space-b" }, {});

    expect(recovered).toBeUndefined();
    // The session-init state machine reads through store.get() after
    // getOrRecover(); it must not see the foreign state either.
    expect(store.get(KEY)).toBeUndefined();
  });

  it("does not serve an L1 state cached under another user", async () => {
    const store = new SessionStore();
    await store.set(KEY, initState());

    const recovered = await store.getOrRecover(KEY, { ...identityA, userId: "user-b" }, {});

    expect(recovered).toBeUndefined();
    expect(store.get(KEY)).toBeUndefined();
  });

  it("does not serve an anonymous L1 state to an authenticated caller", async () => {
    const store = new SessionStore();
    await store.set(
      KEY,
      initState({
        userId: "anonymous",
        sessionInfo: {
          session_id: "conv-1",
          user_id: "anonymous",
          team_id: "team-1",
          agent_id: "agent-a",
          created_at: new Date().toISOString(),
        },
      }),
    );

    const recovered = await store.getOrRecover(KEY, identityA, {});

    expect(recovered).toBeUndefined();
    expect(store.get(KEY)).toBeUndefined();
  });

  it("keeps serving legacy states that carry no identity fields", async () => {
    const store = new SessionStore();
    // Minimal bypass states created by the state machine carry neither
    // sessionInfo nor userId; they must stay readable (no false invalidation).
    await store.set(KEY, {
      status: "initialized",
      keyId: KEY,
      startedAt: Date.now(),
      attemptCount: 0,
      bypassed: true,
    } as SessionInitState);

    const recovered = await store.getOrRecover(KEY, identityA, {});

    expect(recovered?.bypassed).toBe(true);
  });

  it("keeps the owning identity's state readable after a foreign lookup", async () => {
    const store = new SessionStore();
    await store.set(KEY, initState());

    await store.getOrRecover(KEY, { ...identityA, spaceId: "space-b" }, {});

    // A foreign request must not evict the owner's L1 entry: if its L2a
    // write-through had silently failed, L1 is the only surviving copy.
    const recovered = await store.getOrRecover(KEY, identityA, {});
    expect(recovered?.sessionInfo?.agent_id).toBe("agent-a");
  });
});

function makeBindingRepo(binding: SessionBinding | null) {
  return {
    getBinding: vi.fn(async () => binding),
    putBinding: vi.fn(async () => {}),
    deleteBinding: vi.fn(async () => {}),
    touchLastSeen: vi.fn(async () => {}),
  };
}

describe("SessionStore L2b identity ownership", () => {
  it("ignores — but does not delete — a binding owned by another user", async () => {
    const bindingRepo = makeBindingRepo({
      outcome: "initialized",
      userId: "user-a",
      agentId: "agent-a",
      agentSource: "codebuddy",
    });
    const store = new SessionStore(undefined, undefined, bindingRepo);

    const recovered = await store.getOrRecover(KEY, { ...identityA, userId: "user-b" }, {});

    expect(recovered).toBeUndefined();
    // The binding belongs to user-a: deleting it would destroy that user's
    // dormant-session wake-up for a collision they did not cause.
    expect(bindingRepo.deleteBinding).not.toHaveBeenCalled();
  });

  it("still serves the binding to its owning user", async () => {
    const bindingRepo = makeBindingRepo({
      outcome: "initialized",
      userId: "user-a",
      agentId: "agent-a",
      agentSource: "codebuddy",
    });
    const store = new SessionStore(undefined, undefined, bindingRepo);

    // No metadataClient → recovery degrades to a one-shot bypass for the owner.
    const recovered = await store.getOrRecover(KEY, identityA, {});

    expect(recovered?.bypassed).toBe(true);
    expect(bindingRepo.deleteBinding).not.toHaveBeenCalled();
  });

  it("ignores a bypassed binding owned by another user", async () => {
    const bindingRepo = makeBindingRepo({ outcome: "bypassed", userId: "user-a" });
    const store = new SessionStore(undefined, undefined, bindingRepo);

    const recovered = await store.getOrRecover(KEY, { ...identityA, userId: "user-b" }, {});

    expect(recovered).toBeUndefined();
    // B's lookup must not materialise a bypass state on the colliding key…
    expect(bindingRepo.putBinding).not.toHaveBeenCalled();
    // …nor refresh the owner's dormant-session wake-up TTL.
    expect(bindingRepo.touchLastSeen).not.toHaveBeenCalled();
    expect(store.get(KEY)).toBeUndefined();
  });

  it("does not share one rebuild between two identities colliding on the key", async () => {
    const bindingRepo = makeBindingRepo({
      outcome: "initialized",
      userId: "user-a",
      agentId: "agent-a",
      taskId: "task-1",
      agentSource: "codebuddy",
    });
    const metadataClient = {
      getAgent: vi.fn(async () => ({ agent_id: "agent-a", name: "Agent A", prompt: "p" })),
      getTask: vi.fn(async () => ({ task_id: "task-1", title: "Task 1" })),
    };
    const store = new SessionStore(undefined, undefined, bindingRepo);

    const [a, b] = await Promise.all([
      store.getOrRecover(KEY, identityA, {
        metadataClient: metadataClient as unknown as RecoveryContext["metadataClient"],
      }),
      store.getOrRecover(KEY, { ...identityA, userId: "user-b" }, {
        metadataClient: metadataClient as unknown as RecoveryContext["metadataClient"],
      }),
    ]);

    expect(a?.userId).toBe("user-a");
    expect(a?.sessionInfo?.agent_id).toBe("agent-a");
    expect(b).toBeUndefined();
  });
});
