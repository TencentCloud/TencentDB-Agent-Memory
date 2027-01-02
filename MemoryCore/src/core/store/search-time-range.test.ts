/**
 * Time range of a search on the remote backends: checks the request each store
 * sends. SQLite runs the real thing in gateway/search-time-range.test.ts.
 */
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { json } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MongoMemoryStore, type MongoMemoryStoreOptions } from "./mongodb/memory-store.js";
import { TcvdbMemoryStore, type TcvdbMemoryStoreConfig } from "./tcvdb/memory-store.js";

const timeStartMs = Date.parse("2026-03-10T00:00:00Z");
const timeEndMs = Date.parse("2026-03-11T00:00:00Z");

describe("TCVDB search time range", () => {
  let server: Server;
  let requests: Array<{ path: string; filter: unknown }>;

  beforeEach(async () => {
    requests = [];
    server = createServer(async (req, res) => {
      const body = await json(req) as { search?: { filter?: unknown } };
      requests.push({ path: req.url ?? "", filter: body.search?.filter });
      res.end(JSON.stringify({ code: 0, msg: "ok", documents: [[]] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  });

  function createStore(options: Pick<TcvdbMemoryStoreConfig, "embeddingEnabled" | "bm25Encoder">) {
    return new TcvdbMemoryStore({
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      username: "root", apiKey: "key", database: "db", embeddingModel: "model", timeout: 5000, ...options,
    });
  }

  const bm25Encoder = { encodeQueries: () => [[[1, 0.5]]] } as unknown as TcvdbMemoryStoreConfig["bm25Encoder"];

  it.each([
    ["/document/fullTextSearch", { embeddingEnabled: false, bm25Encoder }],
    ["/document/hybridSearch", { embeddingEnabled: true, bm25Encoder }],
    ["/document/search", { embeddingEnabled: true }],
  ])("filters %s by the field that query and count use", async (path, options) => {
    const store = createStore(options);

    await store.searchL0Fts("deploy", 5, { teamId: "team", timeStartMs, timeEndMs });
    await store.searchL1Fts("deploy", 5, { teamId: "team", timeStartMs, timeEndMs });
    await store.searchL0Fts("deploy", 5, { timeStartMs });
    await store.searchL1Fts("deploy", 5, { timeEndMs });
    await store.searchL0Fts("deploy", 5, { teamId: "team" });
    await store.searchL1Fts("deploy", 5);

    expect(requests).toEqual([
      { path, filter: `team_id = "team" and recorded_at_ms >= ${timeStartMs} and recorded_at_ms <= ${timeEndMs}` },
      { path, filter: `team_id = "team" and updated_time_ms >= ${timeStartMs} and updated_time_ms <= ${timeEndMs}` },
      { path, filter: `recorded_at_ms >= ${timeStartMs}` },
      { path, filter: `updated_time_ms <= ${timeEndMs}` },
      { path, filter: 'team_id = "team"' },
      { path, filter: undefined },
    ]);
  });
});

describe("MongoDB search time range", () => {
  let pipelines: Array<Array<Record<string, unknown>>>;
  let store: MongoMemoryStore;

  beforeEach(async () => {
    pipelines = [];
    const collection = {
      createIndexes: async () => [],
      listSearchIndexes: () => ({ toArray: async () => [{ name: "memory_search", queryable: true }] }),
      aggregate: (pipeline: Array<Record<string, unknown>>) => {
        pipelines.push(pipeline);
        return { toArray: async () => [] };
      },
    };
    const pool = {
      getDb: async () => ({ databaseName: "db", collection: () => collection }),
      getClusterProfile: async () => ({ mongot: true, topology: "test", version: "8" }),
    };
    store = new MongoMemoryStore({ pool, mongoConfig: {} } as unknown as MongoMemoryStoreOptions);
    await store.init();
  });

  it.each([
    ["searchL0Fts", "timestamp"],
    ["searchL1Fts", "updated_time_ms"],
  ] as const)("%s drops hits outside the range before the limit", async (search, field) => {
    await store[search]('"deploy"', 5, { teamId: "team", timeStartMs, timeEndMs });
    await store[search]('"deploy"', 5, { timeEndMs });

    const [both, end] = pipelines;
    expect(both.map((stage) => Object.keys(stage)[0])).toEqual(["$search", "$match", "$limit", "$addFields"]);
    expect(both[0]).toMatchObject({ $search: { compound: { filter: [{ equals: { path: "team_id", value: "team" } }] } } });
    expect(both[1]).toEqual({ $match: { [field]: { $gte: timeStartMs, $lte: timeEndMs } } });
    expect(end[1]).toEqual({ $match: { [field]: { $lte: timeEndMs } } });
  });

  it.each(["searchL0Fts", "searchL1Fts"] as const)("%s adds no stage without a range", async (search) => {
    await store[search]('"deploy"', 5, { teamId: "team" });

    expect(pipelines[0].map((stage) => Object.keys(stage)[0])).toEqual(["$search", "$limit", "$addFields"]);
  });
});
