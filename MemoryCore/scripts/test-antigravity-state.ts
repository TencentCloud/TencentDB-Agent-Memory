import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeCapture } from "../src/gateway/antigravity.js";
import { SqliteMetadataStore } from "../src/metadata/store/sqlite-adapter.js";
import type { IMetadataStore } from "../src/metadata/store/interface.js";
import type { MetadataService } from "../src/metadata/service/metadata-service.js";

// Exercise real store arbitration while injecting a crash at the L0 boundary.
// The HTTP smoke test separately exercises the real user and Agent checks.
async function check(store: IMetadataStore) {
  await store.init();
  const metadata = { nativeState: store, verifyAuth: async () => ({ user_id: "u", status: "active" }),
    canCaptureNativeSession: async () => true } as unknown as MetadataService;
  const body = { user_id: "u", team_id: "t", agent_id: "a", session_id: "agy-" + randomUUID(),
    event: { step: 0, fragment: 0, role: "user", content: "same words" } };
  let calls = 0;
  const write = async () => { calls++; return "msg-1"; };
  const send = () => nativeCapture("append", body, "key", "instance", "trace", metadata, write);
  const bindings = await Promise.all(Array.from({ length: 12 }, () =>
    nativeCapture("bind", body, "key", "instance", "trace", metadata, write)));
  for (const binding of bindings) {
    assert.equal(binding.code, 0);
    assert.deepEqual(binding.data, bindings[0].data);
  }
  await Promise.all(Array.from({ length: 12 }, send));
  assert.equal(calls, 1);
  const replay = (await send()).data as { record_id: string; replay: boolean };
  assert.equal(replay.record_id, "msg-1");
  assert.equal(replay.replay, true);
  assert.equal(calls, 1);
  const next = { ...body, event: { ...body.event, step: 1 } };
  const timeout = async () => { calls++; throw Error("lost acknowledgement"); };
  assert.equal((await nativeCapture("append", next, "key", "instance", "trace", metadata, timeout)).code, 503);
  assert.equal((await nativeCapture("append", next, "key", "instance", "trace", metadata, write)).code, 409);
  assert.equal(calls, 2);
  const status = await nativeCapture("status", next, "key", "instance", "trace", metadata, write);
  assert.equal((status.data as {status: string}).status, "uncertain");
  const conflict = await nativeCapture("bind", { ...body, agent_id: "b" }, "key", "instance", "trace", metadata, write);
  assert.equal(conflict.code, 409);
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "agy-receipts-"));
  try {
    const path = join(dir, "state.sqlite");
    const sqlite = new SqliteMetadataStore(path);
    try {
      await check(sqlite);
      assert.equal(sqlite.insertNativeState("reopen", "confirmed"), true);
    } finally { sqlite.close(); }
    const reopened = new SqliteMetadataStore(path);
    try {
      reopened.init();
      assert.equal(reopened.readNativeState("reopen"), "confirmed");
    } finally { reopened.close(); }
    console.log("PASS SQLite receipts, contention, uncertain writes and reopen");
    if (process.argv.includes("--mongo")) {
      const { MongoMemoryServer } = await import("mongodb-memory-server");
      const { MongoClient } = await import("mongodb");
      const { MongoMetadataStore } = await import("../src/metadata/store/mongodb-adapter.js");
      const server = await MongoMemoryServer.create();
      const client = new MongoClient(server.getUri());
      try {
        await client.connect();
        await check(new MongoMetadataStore(client, "agy_test", { ownsClient: false, useTransactions: false }));
        console.log("PASS MongoDB receipts, contention and uncertain writes");
      } finally { await client.close(); await server.stop(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
