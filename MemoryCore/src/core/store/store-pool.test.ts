import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryTdaiConfig } from "../../config.js";
import { getSharedMongoClientPool } from "./mongodb/client-pool.js";

const state = vi.hoisted(() => {
  const created: FakeStore[] = [];
  const init = vi.fn<() => Promise<void>>();
  class FakeStore {
    degraded = false;
    close = vi.fn(async () => {});
    init = init;

    constructor() {
      created.push(this);
    }

    isDegraded() {
      return this.degraded;
    }
  }
  return { FakeStore, created, init };
});

vi.mock("./sqlite/memory-store.js", () => ({ VectorStore: state.FakeStore }));
vi.mock("./tcvdb/memory-store.js", () => ({ TcvdbMemoryStore: state.FakeStore }));
vi.mock("./mongodb/memory-store.js", () => ({ MongoMemoryStore: state.FakeStore }));

const { StorePool } = await import("./store-pool.js");

function makePool(maxStores?: number) {
  const pool = new StorePool({
    mode: "tcvdb",
    memoryCfg: {
      bm25: { enabled: false },
      embedding: { enabled: false },
    } as unknown as MemoryTdaiConfig,
    dataDir: ".",
    maxStores,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  });
  pool.setGraceCloseDelay(0);
  return pool;
}

function holdNextInit() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  state.init.mockReturnValueOnce(gate);
  return release;
}

const vdb = { url: "http://vdb", user: "test", database: "one", apiKey: "key" };

describe("StorePool initialization", () => {
  beforeEach(() => {
    state.created.length = 0;
    state.init.mockReset().mockResolvedValue(undefined);
  });

  it("shares a pending init and only caches its healthy result", async () => {
    const pool = makePool();
    const release = holdNextInit();
    const first = pool.getStore("default", null);
    const second = pool.getStore("default", null);
    expect(pool.size).toBe(0);
    release();

    const store = await first;
    expect(await second).toBe(store);
    expect(await pool.getStore("default", null)).toBe(store);
    expect(state.init).toHaveBeenCalledOnce();
  });

  it("closes a shared failed init once and retries on the next request", async () => {
    const pool = makePool();
    const failure = new Error("temporary database outage");
    state.init.mockRejectedValueOnce(failure);
    const results = await Promise.allSettled([
      pool.getStore("default", null),
      pool.getStore("default", null),
    ]);
    expect(results).toEqual(Array(2).fill({ status: "rejected", reason: failure }));
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
    expect(pool.has("default")).toBe(false);

    await expect(pool.getStore("default", null)).resolves.toBeDefined();
    expect(pool.has("default")).toBe(true);
    expect(state.created).toHaveLength(2);
  });

  it("closes a degraded init without caching it", async () => {
    const pool = makePool();
    const pending = pool.getStore("default", null);
    state.created[0]!.degraded = true;
    await expect(pending).rejects.toThrow(/degraded/);
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);
    await expect(pool.getStore("default", null)).resolves.toBeDefined();
  });

  it("evicts and recreates a cached store after it becomes degraded", async () => {
    const pool = makePool();
    const first = await pool.getStore("default", null);
    state.created[0]!.degraded = true;
    const second = await pool.getStore("default", null);
    expect(second).not.toBe(first);
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
    expect(pool.has("default")).toBe(true);
  });

  it.each(["evict", "closeAll"])("%s prevents a late init from repopulating the pool", async (action) => {
    const pool = makePool();
    const release = holdNextInit();
    const pending = pool.getStore("default", null);
    if (action === "evict") await pool.evict("default");
    else await pool.closeAll();
    release();

    await expect(pending).rejects.toThrow(/cancelled/);
    expect(pool.size).toBe(0);
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
  });

  it("never reuses an evicted init or lets it overwrite the replacement", async () => {
    const pool = makePool();
    const release = holdNextInit();
    const stale = pool.getStore("default", null);
    await pool.evict("default");
    const replacement = pool.getStore("default", null);
    release();

    await expect(stale).rejects.toThrow(/cancelled/);
    const current = await replacement;
    expect(await pool.getStore("default", null)).toBe(current);
    expect(state.created).toHaveLength(2);
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
    expect(state.created[1]!.close).not.toHaveBeenCalled();
  });

  it("keeps a different config's pending init when the old one finishes first", async () => {
    const pool = makePool();
    const releaseOld = holdNextInit();
    const old = pool.getStore("a", vdb);
    const updated = { ...vdb, database: "two" };
    const releaseNew = holdNextInit();
    const replacement = pool.getStore("a", updated);
    releaseOld();
    await expect(old).rejects.toThrow(/cancelled/);
    const next = pool.getStore("a", updated);
    releaseNew();

    expect(await next).toBe(await replacement);
    expect(state.created).toHaveLength(2);
    expect(state.created[0]!.close).toHaveBeenCalledOnce();
    expect(state.created[1]!.close).not.toHaveBeenCalled();
  });

  it("drains evicted Mongo initializations before closing shared clients", async () => {
    const pool = makePool();
    const disconnect = vi.spyOn(getSharedMongoClientPool(), "closeAll");
    const release = holdNextInit();
    const pending = pool.getStore("a", null, {
      endpoint: "mongodb://localhost", database: "one", user: "", password: "",
    });
    await pool.evict("a");
    const closing = pool.closeAll();
    release();

    await expect(pending).rejects.toThrow(/cancelled/);
    await closing;
    expect(disconnect).toHaveBeenCalledAfter(state.created[0]!.close);
    expect(pool.size).toBe(0);
  });

  it("enforces capacity when different instances finish initializing concurrently", async () => {
    const pool = makePool(1);
    const release = holdNextInit();
    const first = pool.getStore("a", vdb);
    const second = await pool.getStore("b", vdb);
    release();
    await first;

    expect(pool.size).toBe(1);
    expect(pool.has("a")).toBe(true);
    expect(second.store.close).toHaveBeenCalledOnce();
  });
});
