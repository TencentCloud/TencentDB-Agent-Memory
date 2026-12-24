import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { beforeEach, describe, expect, it } from "vitest";

import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { IMemoryStore } from "../core/store/types.js";
import { handleV2Route } from "./v2-router.js";
import {
  conversationAddDataSchema,
  conversationQueryDataSchema,
  conversationSearchDataSchema,
  type ApiResponseEnvelope,
  type ConversationItem,
  type ConversationQueryRequest,
} from "./v2-schemas.js";

const scope = { team_id: "team", agent_id: "agent", user_id: "user", session_id: "session" };

describe.each([
  ["v2", "paginated"],
  ["v2", "fallback"],
  ["v3", "paginated"],
  ["v3", "fallback"],
])("/%s/conversation/query (%s)", (version, mode) => {
  let baseUrl: string;
  let store: IMemoryStore;

  beforeEach(async () => {
    store = new VectorStore(":memory:", 0);
    await store.init();
    expect(store.isDegraded()).toBe(false);
    // 仅隐藏可选的分页能力，兼容路径仍使用 SQLite 实际读写。
    if (mode === "fallback") store.queryL0Paginated = undefined;

    const server = createServer(async (req, res) => {
      const handled = await handleV2Route(
        req, res, req.url ?? "", req.method ?? "",
        async <T>(request: IncomingMessage) => await json(request) as T,
        (response, status, body) => response.writeHead(status).end(JSON.stringify(body)),
        {
          getStore: () => store,
          getStorage: () => undefined,
          getEmbedding: () => undefined,
          deployMode: "standalone",
          logger: console,
        },
      );
      if (!handled) res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    baseUrl = `http://127.0.0.1:${address.port}/${version}/conversation`;

    return async () => {
      await server[Symbol.asyncDispose]();
      store.close();
    };
  });

  async function post(action: string, body: object) {
    const response = await fetch(`${baseUrl}/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer test",
        "x-tdai-service-id": "default",
      },
      body: JSON.stringify({ ...scope, ...body }),
    });
    expect(response.status).toBe(200);
    const envelope = await response.json() as ApiResponseEnvelope;
    expect(envelope.code).toBe(0);
    return envelope.data;
  }

  async function add(messages: ConversationItem[]) {
    const data = conversationAddDataSchema.parse(await post("add", { messages }));
    expect(data.total_count).toBe(messages.length);
    expect(data.accepted_ids).toHaveLength(messages.length);
    return data.accepted_ids;
  }

  async function query(filter: ConversationQueryRequest = {}) {
    return conversationQueryDataSchema.parse(await post("query", filter));
  }

  async function search(query: string) {
    return conversationSearchDataSchema.parse(await post("search", { query })).messages;
  }

  it("全文搜索和查询返回相同的发生时间与入库时间，保留搜索分数", async () => {
    const recorded_at = "2026-12-08T22:00:00.000Z";
    const historical = "2026-12-01T10:30:00.500Z";
    const epoch = "1970-01-01T00:00:00.000Z";
    const [a, b] = await add([
      { role: "user", content: "archive alpha", timestamp: historical, recorded_at },
      { role: "assistant", content: "archive beta", timestamp: epoch, recorded_at },
    ]);
    const { messages } = await query();
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a, timestamp: historical, recorded_at }),
      expect.objectContaining({ id: b, timestamp: epoch, recorded_at }),
    ]));
    const hits = await search("archive");
    expect(hits).toHaveLength(2);
    for (const message of messages) {
      expect(hits).toContainEqual({ ...message, score: expect.any(Number) });
    }
  });

  it.each([
    "2026-12-08T22:00:00.000Z",
    "2026-12-08T10:30:00.000Z",
  ])("按发生时间筛选并保留入库时间 %s", async (recorded_at) => {
    const [id] = await add([{
      role: "user", content: "history",
      timestamp: "2026-12-01T10:30:00Z", recorded_at,
    }]);
    const byDay = (date: string) => query({
      time_start: `${date}T00:00:00.000Z`, time_end: `${date}T23:59:59.999Z`,
    });

    expect(await byDay("2026-12-08")).toEqual({ total: 0, messages: [] });
    expect(await byDay("2026-12-01")).toMatchObject({
      total: 1,
      messages: [{
        id, role: "user", content: "history",
        timestamp: "2026-12-01T10:30:00.000Z", recorded_at,
      }],
    });
  });

  it("未传时间时两个字段都使用服务端接收时间", async () => {
    const start = Date.now();
    const [id] = await add([{ role: "assistant", content: "now" }]);
    const end = Date.now();
    const { messages, total } = await query();
    expect(total).toBe(1);
    expect(messages).toMatchObject([{ id, timestamp: expect.any(String), recorded_at: expect.any(String) }]);
    expect(messages[0].timestamp).toBe(messages[0].recorded_at);
    const timestamp = Date.parse(messages[0].timestamp ?? "");
    expect(timestamp).toBeGreaterThanOrEqual(start);
    expect(timestamp).toBeLessThanOrEqual(end);
  });

  it.each([
    8640000000000001, 1796121000000000,
    253402300800000, // 10000 年第一毫秒
    -62167219200001, // 0000 年前一毫秒
  ])("发生时间 %s 无法表示时仅省略该字段，同页消息仍可读", async (timestamp) => {
    const normal = {
      role: "user", content: "normal",
      timestamp: "2026-12-01T10:30:00.000Z", recorded_at: "2026-12-08T22:00:00.000Z",
    } satisfies ConversationItem;
    const [id] = await add([normal]);
    const valid = { ...normal, id };
    const legacy = { id: "legacy", role: "assistant", content: "legacy", recorded_at: "2026-12-09T00:00:00.000Z" };
    // /capture 可写入数值时间，conversation/add 只接受 ISO 字符串。
    expect(await store.upsertL0({
      id: legacy.id, sessionKey: scope.session_id, sessionId: scope.session_id,
      teamId: scope.team_id, userId: scope.user_id, agentId: scope.agent_id,
      role: legacy.role, messageText: legacy.content, recordedAt: legacy.recorded_at, timestamp,
    })).toBe(true);

    const expected = mode === "paginated" && timestamp > 0 ? [legacy, valid] : [valid, legacy];
    expect(await query()).toStrictEqual({ total: 2, messages: expected });
    for (const [offset, item] of expected.entries()) {
      expect(await query({ limit: 1, offset })).toStrictEqual({ total: 2, messages: [item] });
    }
    expect(await search(legacy.content)).toStrictEqual([{ ...legacy, score: expect.any(Number) }]);
  });

  it.each([
    "0000-01-01T00:00:00.000Z",
    "1969-12-31T23:59:59.999Z",
    "1970-01-01T00:00:00.000Z",
    "9999-12-31T23:59:59.999Z",
  ])("保留合法的四位年份时间 %s", async (timestamp) => {
    const recorded_at = "2026-12-08T22:00:00.000Z";
    const [id] = await add([{ role: "user", content: "boundary", timestamp, recorded_at }]);
    expect(await query()).toMatchObject({ total: 1, messages: [{ id, timestamp, recorded_at }] });
  });

  it("分页保留原有顺序和跨页总数", async () => {
    const [a, b, c] = await add([
      { role: "user", content: "a", timestamp: "2026-12-02T10:00:00Z", recorded_at: "2026-12-09T10:00:00Z" },
      { role: "user", content: "b", timestamp: "2026-12-03T10:00:00Z", recorded_at: "2026-12-11T10:00:00Z" },
      { role: "user", content: "c", timestamp: "2026-12-01T10:00:00Z", recorded_at: "2026-12-10T10:00:00Z" },
    ]);
    // SQLite 分页按 timestamp 降序，兼容读取沿用 recorded_at 升序。
    const ids = mode === "paginated" ? [b, a, c] : [a, c, b];
    const first = await query({ limit: 2 });
    const second = await query({ limit: 2, offset: 2 });
    expect(first.total).toBe(3);
    expect(second.total).toBe(3);
    expect(first.messages.map((m) => m.id)).toEqual(ids.slice(0, 2));
    expect(second.messages.map((m) => m.id)).toEqual(ids.slice(2));
  });
});
