import { describe, expect, it, vi } from "vitest";

import type { SessionRepo } from "../../db/sessionRepo.js";
import { SessionStore, type SessionIdentity } from "../store.js";

const keyId = "codex:s1";
const identity: SessionIdentity = { userId: "u1", agentSource: "codex", sessionId: "s1" };

function makeStore(deleteBySessionId: ReturnType<typeof vi.fn>, ttlMs = 1) {
  const repo = {
    getBySessionId: vi.fn(async () => null),
    upsert: vi.fn(async () => {}),
    deleteBySessionId,
  } as unknown as SessionRepo;
  const store = new SessionStore(ttlMs, repo);
  store.bind(keyId, identity);
  return store;
}

describe("SessionStore L1 expiry", () => {
  it("does not delete the authoritative L2a row when a pending L1 entry expires", async () => {
    const deleteBySessionId = vi.fn();
    const store = makeStore(deleteBySessionId);
    await store.set(keyId, {
      status: "pending_team_select",
      keyId,
      startedAt: Date.now() - 60_000,
      attemptCount: 0,
    });

    expect(store.get(keyId)).toBeUndefined();
    expect(deleteBySessionId).not.toHaveBeenCalled();
  });

  it("does not delete the L2a row while cleaning up an expired pending entry", async () => {
    const deleteBySessionId = vi.fn();
    const store = makeStore(deleteBySessionId);
    await store.set(keyId, {
      status: "pending_agent_select",
      keyId,
      startedAt: Date.now() - 60_000,
      attemptCount: 0,
    });

    store.cleanup();
    expect(deleteBySessionId).not.toHaveBeenCalled();
  });
});
