import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { beforeEach, describe, expect, it } from "vitest";
import type { EmbeddingService } from "../core/store/embedding.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { handleV2Route } from "./v2-router.js";

const owner = { teamId: "team", userId: "user", agentId: "agent" };
const headers = {
  "Content-Type": "application/json",
  "Authorization": "Bearer test",
  "x-tdai-service-id": "default",
};
const ids = { team_id: "team", user_id: "user", agent_id: "agent", session_id: "session" };

const inside = "2026-03-10T12:00:00.500Z";
const outside = "2026-03-01T12:00:00.000Z";
const range = { time_start: "2026-03-10T00:00:00Z", time_end: "2026-03-11T00:00:00Z" };

interface Entry {
  id: string;
  /** 0 is the best match, both by keyword and by vector. */
  rank: number;
  at: string;
  teamId?: string;
  word?: string;
  embedded?: boolean;
}

describe.each(["conversation", "atomic"] as const)("POST /v3/%s/search with a time range", (kind) => {
  describe.each(["keyword", "vector", "hybrid"] as const)("%s", (mode) => {
    let baseUrl: string;
    let store: VectorStore;

    beforeEach(async () => {
      const dimensions = mode === "keyword" ? 0 : 2;
      store = new VectorStore(":memory:", dimensions);
      store.init();
      const embedding = {
        embed: async () => Float32Array.of(1, 0),
        getProviderInfo: () => ({ provider: "test", model: "test" }),
      } as unknown as EmbeddingService;

      const server = createServer(async (req, res) => {
        await handleV2Route(
          req, res, req.url ?? "", req.method ?? "",
          async <T>(request: IncomingMessage) => await json(request) as T,
          (response, status, body) => response.writeHead(status).end(JSON.stringify(body)),
          {
            getStore: () => store,
            getStorage: () => undefined,
            getEmbedding: () => (mode === "keyword" ? undefined : embedding),
            deployMode: "standalone",
            logger: { info() {}, warn() {}, error() {} },
          } as Parameters<typeof handleV2Route>[6],
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v3/${kind}`;

      return async () => {
        await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
        store.close();
      };
    });

    function put({ id, rank, at, teamId = owner.teamId, word = "deploy", embedded = true }: Entry) {
      const text = `${word}${" padding".repeat(rank)}`;
      const angle = 0.01 * (rank + 1);
      const vector = embedded && mode !== "keyword" ? Float32Array.of(Math.cos(angle), Math.sin(angle)) : undefined;
      const common = { ...owner, teamId, id, sessionId: "session", sessionKey: "session" };
      const stored = kind === "conversation"
        // Imported later than it was said: the range is about the message time.
        ? store.upsertL0({ ...common, role: "user", messageText: text, recordedAt: "2026-06-01T00:00:00.000Z", timestamp: Date.parse(at) }, vector)
        : store.upsertL1({
            ...common, content: text, type: "episodic", priority: 50, scene_name: "", source_message_ids: [],
            metadata: {}, timestamps: [outside], createdAt: outside, updatedAt: at,
          }, vector);
      expect(stored).toBe(true);
    }

    /** More and better matches than any candidate list holds for `limit: 1`. */
    function crowd(over: Partial<Entry>) {
      for (let rank = 0; rank < 40; rank++) put({ id: `crowd-${rank}`, rank, at: outside, ...over });
    }

    async function post(action: string, body: object): Promise<string[]> {
      const response = await fetch(`${baseUrl}/${action}`, { method: "POST", headers, body: JSON.stringify({ ...ids, ...body }) });
      const envelope = await response.json() as { code: number; data: Record<string, Array<{ id: string }>> };
      expect(envelope).toMatchObject({ code: 0 });
      return envelope.data[kind === "conversation" ? "messages" : "items"].map((hit) => hit.id);
    }

    const search = (body: object) => post("search", { query: mode === "vector" ? "unrelated" : "deploy", limit: 1, ...body });

    it("finds the match in the range behind better matches outside it", async () => {
      crowd({ at: outside });
      put({ id: "target", rank: 60, at: inside });

      expect(await search(range)).toEqual(["target"]);
      expect(await search({})).toEqual(["crowd-0"]);
    });

    it("finds it behind better matches of another team in the same range", async () => {
      crowd({ at: inside, teamId: "other" });
      put({ id: "target", rank: 60, at: inside });

      expect(await search(range)).toEqual(["target"]);
    });

    it("ranks the matches in the range by relevance", async () => {
      for (let rank = 0; rank < 40; rank++) put({ id: `m${rank}`, rank, at: rank % 2 ? inside : outside });

      expect(await search({ ...range, limit: 3 })).toEqual(["m1", "m3", "m5"]);
    });

    it("includes both bounds and accepts either one alone", async () => {
      put({ id: "target", rank: 0, at: inside });

      expect(await search({ time_start: inside, time_end: inside })).toEqual(["target"]);
      expect(await search({ time_start: inside })).toEqual(["target"]);
      expect(await search({ time_end: inside })).toEqual(["target"]);
      expect(await search({ time_start: "2026-03-10T12:00:00Z" })).toEqual(["target"]);
      expect(await search({ time_start: "2026-03-10T12:00:00.501Z" })).toEqual([]);
      expect(await search({ time_end: "2026-03-10T12:00:00.499Z" })).toEqual([]);
      expect(await search({ time_end: "2026-03-10T12:00:00Z" })).toEqual([]);
    });

    it("selects the same records as the query endpoint", async () => {
      for (let i = 0; i < 6; i++) put({ id: `m${i}`, rank: i, at: `2026-03-${10 + i}T00:00:00.000Z` });

      for (const window of [{}, { time_start: "2026-03-12T00:00:00.000Z" }, { time_end: "2026-03-12T00:00:00.000Z" }]) {
        const found = await search({ ...window, limit: 100 });
        expect(found.sort()).toEqual((await post("query", { ...window, limit: 100 })).sort());
      }
    });

    if (mode === "vector") {
      it("falls back when NaN distances fill the KNN window", async () => {
        put({ id: "bare", rank: 50, at: inside, embedded: false });
        put({ id: "target", rank: 60, at: inside });
        // Some SQLite bindings expose undefined cosine distances as null instead.
        const key = kind === "conversation" ? "stmtL0SearchVec" : "stmtSearchVec";
        const original = store[key];
        try {
          Object.assign(store, { [key]: {
            all: (_query: Buffer, k: number) => Array.from({ length: k }, () => ({
              record_id: "bare", distance: Number.NaN,
            })),
          } });
          expect(await search(range)).toEqual(["target"]);
        } finally {
          store[key] = original;
        }
      });

      it("skips records in the range that have no usable vector", async () => {
        // Older versions stored a zero vector when embedding failed. KNN returns those first.
        const insertVector = store["db"].prepare(`INSERT INTO ${kind === "conversation" ? "l0_vec" : "l1_vec"} VALUES (?, ?, ?)`);
        for (let i = 0; i < 40; i++) {
          put({ id: `bare-${i}`, rank: 50, at: inside, embedded: false });
          if (i % 2) insertVector.run(`bare-${i}`, new Uint8Array(8), inside);
        }
        crowd({ at: outside });
        put({ id: "target", rank: 60, at: inside });

        expect(await search(range)).toEqual(["target"]);
      });
    }

    if (mode === "hybrid") {
      it("returns matches in the range that only one of the two searches finds", async () => {
        crowd({ at: outside });
        put({ id: "by-keyword", rank: 60, at: inside, embedded: false });
        put({ id: "by-vector", rank: 60, at: inside, word: "release" });

        expect((await search({ ...range, limit: 5 })).sort()).toEqual(["by-keyword", "by-vector"]);
      });
    }
  });
});
