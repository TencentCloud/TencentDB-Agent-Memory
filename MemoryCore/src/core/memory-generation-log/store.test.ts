import { describe, expect, it } from "vitest";

import type { StorageAdapter } from "../storage/adapter.js";
import { buildGenerationLogIdentity, MemoryGenerationLogStore } from "./store.js";

describe("MemoryGenerationLogStore.getByLogId", () => {
  function storeWithReadSpy() {
    let reads = 0;
    const storage = {
      type: "cos",
      async readFile() {
        reads += 1;
        return null;
      },
    } as unknown as StorageAdapter;
    return {
      store: new MemoryGenerationLogStore(storage, "inst"),
      reads: () => reads,
    };
  }

  it("returns null for timestamps that cannot form a valid date", async () => {
    const { store, reads } = storeWithReadSpy();

    await expect(
      store.getByLogId("mgl_l1_succeeded_999999999999999999999999999_anchor_abc123"),
    ).resolves.toBeNull();
    expect(reads()).toBe(0);
  });

  it("rejects timestamps beyond the supported reverse-timestamp range before storage lookup", async () => {
    const { store, reads } = storeWithReadSpy();

    await expect(
      store.getByLogId("mgl_l1_succeeded_10000000000000_anchor_abc123"),
    ).resolves.toBeNull();
    expect(reads()).toBe(0);
  });

  it("still looks up a valid generation log id", async () => {
    const { store, reads } = storeWithReadSpy();
    const identity = buildGenerationLogIdentity("l1", 1_700_000_000_000, "anchor");

    await expect(store.getByLogId(identity.logId)).resolves.toBeNull();
    expect(reads()).toBe(1);
  });
});
