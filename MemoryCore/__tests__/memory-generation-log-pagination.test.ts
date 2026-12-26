import { describe, expect, it } from "vitest";

import {
  MemoryGenerationLogStore,
  buildGenerationLogIdentity,
} from "../src/core/memory-generation-log/store.js";
import { StorageAdapter } from "../src/core/storage/adapter.js";
import type {
  IStorageBackend,
  ListEntry,
  ListObjectsOptions,
  ListResult,
  PutObjectOptions,
  StorageObject,
} from "../src/core/storage/types.js";

class MemoryBackend implements IStorageBackend {
  readonly type = "cos" as const;
  private readonly objects = new Map<string, Buffer>();

  async putObject(key: string, content: string | Buffer, _opts?: PutObjectOptions): Promise<void> {
    this.objects.set(key, Buffer.isBuffer(content) ? content : Buffer.from(content));
  }

  async appendObject(key: string, content: string | Buffer): Promise<void> {
    const prev = this.objects.get(key) ?? Buffer.alloc(0);
    this.objects.set(key, Buffer.concat([prev, Buffer.isBuffer(content) ? content : Buffer.from(content)]));
  }

  async getObject(key: string): Promise<StorageObject | null> {
    const content = this.objects.get(key);
    return content ? { key, content, size: content.length } : null;
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  async listObjects(prefix: string, opts?: ListObjectsOptions): Promise<ListResult> {
    const maxKeys = opts?.maxKeys ?? 100;
    const matched = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort()
      .filter((key) => !opts?.marker || key > opts.marker);
    const pageKeys = matched.slice(0, maxKeys);
    const entries: ListEntry[] = pageKeys.map((key) => ({
      key,
      size: this.objects.get(key)!.length,
      lastModified: new Date(0),
      isDirectory: false,
    }));
    return {
      entries,
      nextMarker: matched.length > pageKeys.length ? pageKeys[pageKeys.length - 1] : undefined,
    };
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    let deleted = 0;
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) {
        this.objects.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }
}

function makeStore(): { store: MemoryGenerationLogStore; backend: MemoryBackend } {
  const backend = new MemoryBackend();
  return { store: new MemoryGenerationLogStore(new StorageAdapter(backend), "instance-1"), backend };
}

async function add(
  backend: MemoryBackend,
  layer: "l1" | "l2" | "l3",
  finishedAtMs: number,
  anchor: string,
  status: "succeeded" | "failed" = "succeeded",
): Promise<void> {
  const { key } = buildGenerationLogIdentity(layer, finishedAtMs, anchor, status);
  await backend.putObject(key, "{}");
}

async function collect(
  store: MemoryGenerationLogStore,
  filter: { startTimeMs: number; endTimeMs: number; layer?: "l1" | "l2" | "l3"; status?: "succeeded" | "failed" },
  limit: number,
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ ...filter, limit, cursor });
    ids.push(...page.items.map((item) => item.log_id));
    cursor = page.next_cursor;
  } while (cursor);
  return ids;
}

const HOUR = Date.UTC(2026, 0, 1, 10, 0, 0);

describe("MemoryGenerationLogStore.list pagination", () => {
  it("returns every entry once when timestamps tie", async () => {
    const { store, backend } = makeStore();
    const ts = HOUR + 5_000;
    await add(backend, "l1", ts, "a");
    await add(backend, "l1", ts, "Z");
    const filter = { startTimeMs: HOUR, endTimeMs: HOUR + 3_600_000 - 1 };

    const expected = await collect(store, filter, 100);
    expect(expected).toHaveLength(2);
    expect(await collect(store, filter, 1)).toEqual(expected);
  });

  it("orders entries across layers by timestamp, not layer name", async () => {
    const { store, backend } = makeStore();
    await add(backend, "l1", HOUR + 1_000, "older");
    await add(backend, "l2", HOUR + 2_000, "newer");
    const filter = { startTimeMs: HOUR, endTimeMs: HOUR + 3_600_000 - 1 };

    const expected = await collect(store, filter, 100);
    expect(expected).toHaveLength(2);
    expect(await collect(store, filter, 1)).toEqual(expected);
  });

  it("does not omit an L2 success behind a full storage page", async () => {
    const { store, backend } = makeStore();
    const startTimeMs = HOUR + 1;
    const endTimeMs = HOUR + 3_600_000 - 1;
    for (let i = 0; i < 1_000; i += 1) {
      await add(backend, "l2", HOUR, `failed-${i}`, "failed");
    }
    await add(backend, "l1", HOUR + 2_000, "l1-older-1");
    await add(backend, "l1", HOUR + 3_000, "l1-older-2");
    await add(backend, "l2", HOUR + 5_000, "l2-success");
    const filter = { startTimeMs, endTimeMs };

    const expected = await collect(store, filter, 100);
    expect(expected).toHaveLength(3);
    for (const limit of [1, 2, 3]) {
      expect(await collect(store, filter, limit)).toEqual(expected);
    }
    const l2Only = await collect(store, { ...filter, layer: "l2" }, 1);
    expect(l2Only).toEqual([expect.stringContaining("l2-success")]);
  });
});
