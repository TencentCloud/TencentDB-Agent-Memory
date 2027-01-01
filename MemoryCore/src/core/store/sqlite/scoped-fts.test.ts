import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VectorStore } from "./memory-store.js";

describe("SQLite scoped full-text search", () => {
  let store: VectorStore;

  beforeEach(() => {
    store = new VectorStore(":memory:", 0);
    store.init();
    expect(store.isFtsAvailable()).toBe(true);

    const date = "2026-01-01T00:00:00.000Z";
    for (let i = 0; i <= 12; i++) {
      const target = i === 12;
      const text = target ? "release schedule for the next maintenance window" : "release";
      const record = {
        id: target ? "target" : `other-${i}`,
        sessionKey: "shared-channel",
        sessionId: target ? "quiet-session" : "busy-session",
        teamId: "same-team",
      };
      expect(store.upsertL0({
        ...record, messageText: text, role: "user", recordedAt: date, timestamp: Date.parse(date),
      }, undefined)).toBe(true);
      expect(store.upsertL1({
        ...record, content: text, type: "episodic", priority: 1, scene_name: "release",
        source_message_ids: [], metadata: {}, timestamps: [date], createdAt: date, updatedAt: date,
      }, undefined)).toBe(true);
    }
  });

  afterEach(() => store.close());

  it.each(["searchL0Fts", "searchL1Fts"] as const)("%s ranks matches within the requested scope", (method) => {
    const unscoped = store[method]("release", 10);
    expect(unscoped).toHaveLength(10);
    expect(unscoped.every(hit => hit.session_id === "busy-session")).toBe(true);

    const scope = { teamId: "same-team", sessionId: "quiet-session" };
    expect(store[method]("release", 2, scope).map(hit => hit.record_id)).toEqual(["target"]);
    expect(store[method]("release", 2, { ...scope, teamId: "missing-team" })).toEqual([]);
    expect(store[method]("release", 2, { ...scope, sessionId: "busy-session" })).toHaveLength(2);
    expect(store[method]("release", 10, {})).toEqual(unscoped);
  });
});
