import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { expect, it, onTestFinished } from "vitest";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { handleV2Route } from "./v2-router.js";

const monday = "2026-06-01T09:00:00.000Z";
const wednesday = "2026-06-03T10:00:00.000Z";
const friday = "2026-06-05T16:00:00.000Z";

async function setup() {
  const store = new VectorStore(":memory:", 0);
  store.init();
  const server = createServer(async (req, res) => {
    const handled = await handleV2Route(
      req, res, req.url ?? "", req.method ?? "",
      async <T>(request: typeof req) => await json(request) as T,
      (response, status, body) => response.writeHead(status).end(JSON.stringify(body)),
      {
        getStore: () => store, getStorage: () => undefined, getEmbedding: () => undefined,
        deployMode: "standalone", logger: console,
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
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  const url = `http://127.0.0.1:${address.port}`;

  function save(id: string, timestamps: string[], updatedAt = friday) {
    expect(store.upsertL1({
      id, timestamps, updatedAt, createdAt: monday, content: "Cutover confirmed.", type: "work_fact",
      scene_name: "release", priority: 60, version: 1, metadata: {}, source_message_ids: [],
      sessionKey: "planning", sessionId: "planning", teamId: "shop", userId: "alice", agentId: "ops",
    }, undefined)).toBe(true);
  }

  async function post(path: string, body: object, status = 200) {
    const res = await fetch(`${url}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "test" },
      body: JSON.stringify({ team_id: "shop", user_id: "alice", agent_id: "ops", session_id: "review", ...body }),
    });
    const result = await res.json();
    expect(res.status).toBe(status);
    return result;
  }
  return { store, save, post };
}

it("keeps the event range in search across repeated edits of a merged note", async () => {
  const { save, post } = await setup();
  save("decision", [monday, friday]);

  for (const [api, version] of [["v3", 2], ["v2", 3]] as const) {
    const content = `Billing cutover confirmed. Revision ${version}.`;
    expect(await post(`${api}/atomic/update`, { id: "decision", content })).toMatchObject({
      code: 0, data: { version: `v${version}` },
    });
    expect(await post(`${api}/atomic/search`, { query: "cutover" })).toMatchObject({
      code: 0, data: { items: [{ id: "decision", content, version, created_at: monday, updated_at: friday }] },
    });
  }
});

it("preserves the target's primary timestamp and both bounds when another note sorts first", async () => {
  const { store, save, post } = await setup();
  save("older", [monday], monday);
  save("decision", [wednesday, monday, friday]);
  expect(await post("v3/atomic/update", { id: "decision", content: "Billing cutover confirmed." })).toMatchObject({ code: 0 });
  expect(store.queryL1Records().find(row => row.record_id === "decision")).toMatchObject({
    timestamp_str: wednesday, timestamp_start: monday, timestamp_end: friday,
  });
});

it("retains stored bounds even when the primary timestamp is empty", async () => {
  const { store, save, post } = await setup();
  save("decision", [monday, friday]);
  store.getRawDb().exec("UPDATE l1_records SET timestamp_str = ''");
  await post("v2/atomic/update", { id: "decision", content: "Friday cutover." });
  expect(await post("v2/atomic/search", { query: "cutover" })).toMatchObject({
    data: { items: [{ created_at: monday, updated_at: friday }] },
  });
});

it("does not copy another note's history into an unknown ID", async () => {
  const { store, save, post } = await setup();
  save("existing", [monday, friday]);
  expect(await post("v3/atomic/update", { id: "missing", content: "Cutover cancelled." }, 404)).toMatchObject({ code: 404 });
  expect(store.queryL1Records().map(row => row.record_id)).toEqual(["existing"]);
});
