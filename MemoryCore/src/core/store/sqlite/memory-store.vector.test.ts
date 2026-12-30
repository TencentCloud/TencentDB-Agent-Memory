import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IsolationFilter } from "../types.js";
import { VectorStore } from "./memory-store.js";

const query = new Float32Array([1, 0]);
const billing = { teamId: "shop", userId: "dev", agentId: "release", taskId: "billing" };
const session = { sessionId: "yesterday", sessionKey: "team's channel" };
const at = "2026-01-01T00:00:00Z";

describe.each(["L0", "L1"] as const)("%s scoped SQLite vector search", (layer) => {
  let store: VectorStore;

  beforeEach(() => {
    store = new VectorStore(":memory:", query.length);
    store.init();
  });

  afterEach(() => store.close());

  function save(id: string, vector: number[] | undefined, scope: IsolationFilter = {}) {
    const common = { id, ...billing, ...session, ...scope };
    const embedding = vector && new Float32Array(vector);
    const saved = layer === "L0"
      ? store.upsertL0({
          ...common, role: "user", messageText: id, recordedAt: at, timestamp: Date.parse(at),
        }, embedding)
      : store.upsertL1({
          ...common, content: id, type: "work_fact", priority: 50, scene_name: "",
          source_message_ids: [], metadata: {}, timestamps: [at], createdAt: at, updatedAt: at,
        }, embedding);
    expect(saved).toBe(true);
  }

  function search(k: number, filter?: IsolationFilter) {
    return layer === "L0"
      ? store.searchL0Vector(query, k, undefined, filter)
      : store.searchL1Vector(query, k, undefined, filter);
  }

  it("keeps a previous session's task memory visible as other tasks grow", () => {
    save("billing rollout", [4, 3]);
    save("pending embedding", undefined);
    const before = search(2, billing);
    expect(before.map(row => row.record_id)).toEqual(["billing rollout"]);

    for (let i = 0; i < 128; i++) {
      save(`storefront ${i}`, [1, 0], { taskId: "storefront" });
    }

    expect(search(2, billing)).toEqual(before);
    expect(search(2, { ...billing, taskId: "unknown" })).toEqual([]);
    expect(search(2).map(row => row.task_id)).toEqual(["storefront", "storefront"]);
  });

  it("only retries a short result and retains valid hits if that retry fails", () => {
    save("nearest", [1, 0]);
    for (let i = 0; i < 16; i++) {
      save(`storefront ${i}`, [4, 3], { taskId: "storefront" });
    }
    let retried = false;
    store.getRawDb().function("vec_distance_cosine", (_embedding, _query) => {
      retried = true;
      throw new Error("scoped distance unavailable");
    });

    expect(search(1, billing).map(row => row.record_id)).toEqual(["nearest"]);
    expect(retried).toBe(false);
    expect(search(2, billing).map(row => row.record_id)).toEqual(["nearest"]);
    expect(retried).toBe(true);
  });

  it("keeps unfiltered hits when the buffer would exceed vec0's k limit", () => {
    save("nearest", [1, 0]);
    save("farther", [0, 1]);
    // 4,086 + 10 still fits. One more candidate used to turn both hits into an empty result.
    const expected = ["nearest", "farther"];
    for (const k of [4086, 4087, 4096, 4097]) {
      expect(search(k).map(row => row.record_id)).toEqual(expected);
    }
  });

  it("does not exceed the vec0 k limit when over-fetching for a large scope", () => {
    save("billing rollout", [4, 3]);
    // The usual 5x window would request 4,100 candidates, above vec0's 4,096 limit.
    expect(search(820, billing).map(row => row.record_id)).toEqual(["billing rollout"]);
  });

  it("fills a partial top-k without duplicates and respects every supplied dimension", () => {
    save("nearest", [1, 0]);
    save("next", [3, 4]);
    save("last", [0, 1]);
    const filter = { ...billing, ...session };
    for (const key of Object.keys(filter)) {
      for (let i = 0; i < 16; i++) {
        save(`${key}-${i}`, [4, 3], { [key]: "elsewhere" });
      }
    }

    const rows = search(2, filter);
    expect(rows.map(row => row.record_id)).toEqual(["nearest", "next"]);
    expect(rows[0].score).toBeCloseTo(1);
    expect(rows[1].score).toBeCloseTo(0.6);
  });
});
