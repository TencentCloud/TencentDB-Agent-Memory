import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { describe, expect, it, onTestFinished } from "vitest";

import type { MemoryRecord } from "../core/record/l1-writer.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { IMemoryStore } from "../core/store/types.js";
import { handleV2Route } from "./v2-router.js";
import type { ApiResponseEnvelope, AtomicQueryRequest } from "./v2-schemas.js";

const scope = { team_id: "team", agent_id: "agent", user_id: "user", task_id: "task" };
const second = "2026-12-01T10:30:00";
const whole = `${second}Z`;
const zero = `${second}.000Z`;
const half = `${second}.500Z`;

async function setup(mode: "paginated" | "fallback" | "unavailable" = "paginated") {
  const store: IMemoryStore = new VectorStore(":memory:", 0);
  await store.init();
  expect(store.isDegraded()).toBe(false);
  // 仅隐藏可选的分页方法，兼容读取和独立计数仍走真实 SQLite。
  if (mode === "fallback") store.queryL1Paginated = undefined;

  const server = createServer(async (req, res) => {
    const handled = await handleV2Route(
      req, res, req.url ?? "", req.method ?? "",
      async <T>(request: IncomingMessage) => await json(request) as T,
      (response, status, body) => response.writeHead(status).end(JSON.stringify(body)),
      {
        getStore: () => mode === "unavailable" ? undefined : store,
        getStorage: () => undefined,
        getEmbedding: () => undefined,
        deployMode: "standalone",
        logger: console,
      },
    );
    if (!handled) res.writeHead(404).end();
  });
  onTestFinished(async () => {
    await server[Symbol.asyncDispose]();
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function post(path: string, body: object, status = 200, field?: string) {
    const response = await fetch(baseUrl + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer test",
        "x-tdai-service-id": "default",
      },
      body: JSON.stringify({ ...scope, ...body }),
    });
    expect(response.status).toBe(status);
    if (status === 404) return response.text();
    const envelope = await response.json() as ApiResponseEnvelope;
    expect(envelope.code).toBe(status === 200 ? 0 : status);
    expect(envelope.request_id).toMatch(/\S/);
    if (field) expect(envelope.message).toContain(field);
    return envelope.data;
  }

  const times = new Map<string, string>();
  async function add(id: string, updatedAt: string, overrides?: Partial<MemoryRecord>) {
    expect(await store.upsertL1({
      content: id, type: "persona", priority: 50, scene_name: "", source_message_ids: [],
      metadata: {}, timestamps: ["2026-11-01T00:00:00Z"], createdAt: "2026-11-02T00:00:00Z",
      sessionKey: "key", sessionId: "session", teamId: scope.team_id, userId: scope.user_id,
      agentId: scope.agent_id, taskId: scope.task_id, ...overrides, id, updatedAt,
    })).toBe(true);
    times.set(id, updatedAt);
  }

  async function check(query: AtomicQueryRequest, ids: string[], total = ids.length) {
    const { time_start, time_end, type } = query;
    const v3 = await post("/v3/atomic/query", query);
    const v2 = await post("/v2/atomic/query", query);
    const count = await post("/v3/atomic/count", { time_start, time_end, type });
    const items = ids.map((id) => expect.objectContaining({
      id, updated_at: times.get(id), version: expect.any(Number),
    }));
    expect({ v3, v2, count }, JSON.stringify(query)).toEqual({
      v3: { items, total }, v2: { items, total }, count: { total },
    });
  }

  return { store, add, check, post };
}

describe.each(["paginated", "fallback"] as const)("atomic query & count (%s)", (mode) => {
  it.each<[string | undefined, string | undefined, boolean]>([
    [undefined, undefined, true],
    [whole, undefined, true],
    [zero, undefined, true],
    [undefined, whole, false],
    [undefined, zero, false],
    [half, undefined, true],
    [undefined, half, true],
    [half, half, true],
    [`${second}.5Z`, `${second}.50Z`, true],
    [`${second}.5000Z`, `${second}.5Z`, true],
    [`${second}.50Z`, `${second}.5000Z`, true],
    [`${second}.5001Z`, undefined, false],
    [undefined, `${second}.499999Z`, false],
    [`${second}.501Z`, `${second}.499Z`, false],
    [`${second}.499999Z`, `${second}.500001Z`, true],
    [`${second}.050Z`, undefined, true],
  ])(".500Z 在闭区间 [%s, %s] 内为 %s", async (time_start, time_end, matches) => {
    const { add, check } = await setup(mode);
    await add("r", half);
    await check({ time_start, time_end }, matches ? ["r"] : []);
  });

  it("混合精度按时刻过滤，保留原文、原顺序和存量", async () => {
    const { store, add, check } = await setup(mode);
    await add("a", whole);
    await add("b", zero);
    await add("c", `${second}.5Z`);
    await add("d", half);
    await add("e", `${second}.5001Z`);
    await add("f", "2026-12-01T10:30:01Z");
    const before = await store.queryL1Records();
    expect(before).toHaveLength(6);
    const paged = mode === "paginated";
    await check({ time_start: whole, time_end: zero }, paged ? ["a", "b"] : ["b", "a"]);
    await check({ time_start: half, time_end: half }, paged ? ["c", "d"] : ["d", "c"]);
    await check({ time_start: `${second}.5001Z`, time_end: "2026-12-01T10:30:01.000Z" },
      paged ? ["f", "e"] : ["e", "f"]);
    expect(await store.queryL1Records()).toEqual(before);
  });

  it("保留任意位小数的前导零和非零尾数", async () => {
    const { add, check } = await setup(mode);
    const prefix = `${second}.05${"0".repeat(80)}`;
    await add("below", `${second}.05Z`);
    await add("exact", `${prefix}100Z`);
    await add("above", `${prefix}11Z`);
    await check({ time_start: `${prefix}1Z`, time_end: `${prefix}10Z` }, ["exact"]);
  });

  it("跨日不将 .9999Z 舍入下一秒", async () => {
    const { add, check } = await setup(mode);
    const last = "2026-12-01T23:59:59.9999Z";
    const midnight = "2026-12-02T00:00:00Z";
    await add("before", "2026-12-01T23:59:59.999Z");
    await add("last", last);
    await add("next", midnight);
    await add("after", "2026-12-02T00:00:00.0001Z");
    await check({ time_start: last, time_end: midnight },
      mode === "paginated" ? ["next", "last"] : ["last", "next"]);
  });

  it("空串及同秒的非 UTC 旧值继续按原文比较", async () => {
    const { add, check } = await setup(mode);
    await add("empty", "");
    await add("no-digits", `${second}.Z`);
    await add("non-digit", `${second}.5xZ`);
    await add("missing-z", `${second}.500`);
    await check({ time_end: half }, mode === "paginated" ? ["missing-z", "empty"] : ["empty", "missing-z"]);
    await check({ time_start: half }, mode === "paginated" ? ["no-digits", "non-digit"] : ["non-digit", "no-digits"]);
    await check({ time_start: whole }, []);
  });

  it("仅对 Z 结尾的同秒时间修正小数，+00:00 旧值仍按原文比较", async () => {
    const { add, check } = await setup(mode);
    await add("utc", half);
    await add("offset", `${second}.500+00:00`);
    // 两行表示同一时刻，但偏移格式的原文排在整秒的 Z 之前。
    await check({ time_start: whole }, ["utc"]);
    await check({ time_end: whole }, ["offset"]);
  });

  it("先按时间、类型和隔离字段过滤，再计数和切页", async () => {
    const { add, check } = await setup(mode);
    await add("p", `${second}.100Z`);
    await add("q", half);
    await add("s", `${second}.900Z`);
    await add("outside", `${second}.9001Z`);
    await add("type", half, { type: "episodic" });
    await add("team", half, { teamId: "other" });
    await add("user", half, { userId: "other" });
    await add("agent", half, { agentId: "other" });
    await add("task", half, { taskId: "other" });
    const filter = { type: "persona", time_start: whole, time_end: `${second}.900Z`, limit: 2 };
    const paged = mode === "paginated";
    await check({ ...filter, offset: 0 }, paged ? ["s", "q"] : ["p", "q"], 3);
    await check({ ...filter, offset: 2 }, paged ? ["p"] : ["s"], 3);
    await check({ ...filter, offset: 3 }, [], 3);
  });

  it("不传时间和分页时返回前 20 条和完整总数", async () => {
    const { add, check } = await setup(mode);
    const ids = Array.from({ length: 21 }, (_, i) => String(i).padStart(2, "0"));
    for (const id of ids) await add(id, `2026-12-01T10:30:${id}.000Z`);
    await check({}, mode === "paginated" ? ids.slice(1).reverse() : ids.slice(0, 20), 21);
  });
});

describe("atomic 请求校验与兼容行为", () => {
  it("SQLite 不将含嵌入 NUL 的存量文本识别为合法时间", async () => {
    const { add, check } = await setup();
    await add("valid", half);
    await add("invalid", `${half}\0extra`);
    await check({ time_start: whole }, ["valid"]);
  });

  it.each(["time_start", "time_end"])("%s 必须是字符串，只有 query 要求 UTC 格式", async (field) => {
    const { add, post } = await setup();
    await add("r", half);
    for (const value of [0, null, [whole]]) {
      await post("/v3/atomic/query", { [field]: value }, 400, field);
      await post("/v2/atomic/query", { [field]: value }, 400, field);
      await post("/v3/atomic/count", { [field]: value }, 400, field);
    }
    for (const value of [
      "", "not-a-date", "2026-02-30T10:30:00Z", "2026-12-01", "2026-12-01T10:30Z",
      second, `${second}+00:00`,
    ]) {
      await post("/v3/atomic/query", { [field]: value }, 400, field);
      await post("/v2/atomic/query", { [field]: value }, 400, field);
      const matches = !value || (field === "time_start" ? half >= value : half <= value);
      expect(await post("/v3/atomic/count", { [field]: value })).toEqual({ total: matches ? 1 : 0 });
    }
  });

  it("count 独立处理合法端与非 UTC 端", async () => {
    const { add, post } = await setup();
    await add("r", half);
    expect(await post("/v3/atomic/count", { time_start: whole, time_end: "not-a-date" })).toEqual({ total: 1 });
    expect(await post("/v3/atomic/count", { time_start: "2026-12-01", time_end: whole })).toEqual({ total: 0 });
  });

  it("count 兼容带偏移或 NUL 的字符串边界，query 拒绝这些边界", async () => {
    const { add, post } = await setup();
    await add("r", whole);
    for (const bound of [`${second}.500+00:00`, `${half}\0extra`]) {
      await post("/v2/atomic/query", { time_start: bound }, 400, "time_start");
      await post("/v3/atomic/query", { time_start: bound }, 400, "time_start");
      // 原文中整秒的 Z 排在小数点之后，合法的 .500Z 则按时刻比较。
      expect(await post("/v3/atomic/count", { time_start: bound })).toEqual({ total: 1 });
      expect(await post("/v3/atomic/count", { time_end: bound })).toEqual({ total: 0 });
    }
    expect(await post("/v3/atomic/count", { time_start: half })).toEqual({ total: 0 });
    expect(await post("/v3/atomic/count", { time_end: half })).toEqual({ total: 1 });
  });

  it("分页参数越界返回 400", async () => {
    const { post } = await setup();
    for (const path of ["/v2/atomic/query", "/v3/atomic/query"]) {
      await post(path, { limit: 0 }, 400, "limit");
      await post(path, { limit: 101 }, 400, "limit");
      await post(path, { offset: -1 }, 400, "offset");
    }
  });

  it("v3 缺少隔离字段返回 422，v2 未注册 count", async () => {
    const { post } = await setup();
    for (const field of ["team_id", "user_id", "agent_id"]) {
      await post("/v3/atomic/query", { [field]: undefined }, 422, field);
      await post("/v3/atomic/count", { [field]: undefined }, 422, field);
    }
    await post("/v2/atomic/count", {}, 404);
  });

  it("合法请求在存储不可用时返回 503", async () => {
    const { post } = await setup("unavailable");
    await post("/v3/atomic/query", { time_start: whole }, 503);
    await post("/v3/atomic/count", { time_end: half }, 503);
    await post("/v2/atomic/query", { time_end: half }, 503);
  });
});
