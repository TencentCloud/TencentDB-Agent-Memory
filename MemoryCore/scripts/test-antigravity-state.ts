import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeCapture, NativeRejected } from "../src/gateway/antigravity.js";
import { SqliteMetadataStore } from "../src/metadata/store/sqlite-adapter.js";
import type { IMetadataStore, NativeSessionStore } from "../src/metadata/store/interface.js";
import type { MetadataService } from "../src/metadata/service/metadata-service.js";

// Exercise real store arbitration while injecting a crash at the L0 boundary.
// The HTTP smoke test separately exercises the real user and Agent checks.
async function check(store: IMetadataStore & NativeSessionStore) {
  await store.init();
  const metadata = { nativeState: store, canCaptureNativeSession: async () => true } as unknown as MetadataService;
  const body = { user_id: "u", team_id: "t", agent_id: "a", session_id: "agy-" + randomUUID() };
  const bind = (agent_id = "a") => nativeCapture("bind", { ...body, agent_id }, "instance", "trace", metadata, async () => "");
  const bindings = await Promise.all(Array.from({ length: 12 }, () => bind()));
  for (const result of bindings) assert.equal(result.code, 0);
  assert.equal((await bind("b")).message, "BINDING_CONFLICT");

  const hash = (fields: unknown[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
  const key = hash(["antigravity", "instance", "u", body.session_id]);
  const fingerprint = hash(["user", "same words"]);
  for (const channel of ["chat", "skill"]) {
    const receipt = (step: number) => hash([channel, key, step, 0]);
    const value = (id: string) => channel === "chat" ? id : { count: 1, id };
    const send = (step: number, write: () => Promise<ReturnType<typeof value>>, content = "same words") =>
      nativeCapture("append", { ...body, channel, event: { step, fragment: 0, role: "user", content } },
        "instance", "trace", metadata, write);
    const neverWrite = async (): Promise<never> => assert.fail("unexpected append");

    // Neither an identical retry nor conflicting content may enter the writer.
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<ReturnType<typeof value>>();
    const slow = send(0, async () => { entered.resolve(); return resume.promise; });
    await entered.promise;
    assert.equal((await send(0, neverWrite, "changed")).message, "EVENT_CONFLICT");
    assert.equal((await send(0, neverWrite)).message, "IN_PROGRESS");
    resume.resolve(value("first"));
    const original = await slow;
    assert.equal(original.code, 0);
    const replay = await send(0, neverWrite);
    assert.equal((original.data as { duplicate: boolean }).duplicate, false);
    assert.equal((replay.data as { duplicate: boolean }).duplicate, true);
    assert.deepEqual((replay.data as { result: unknown }).result, value("first"));
    assert.deepEqual(JSON.parse((await store.readNativeState(receipt(0)))!), { fingerprint, result: value("first") });
    assert.equal((await send(0, neverWrite, "changed")).message, "EVENT_CONFLICT");

    const deny = async () => { throw new NativeRejected(4291, "MEMORY_LIMIT_EXCEEDED"); };
    const denied = await send(1, deny);
    assert.equal(denied.code, 4291);
    assert.deepEqual(denied.data, { retryable: false });
    assert.equal(await store.readNativeState(receipt(1)), null);
    assert.equal((await send(1, async () => { throw Error("unknown outcome"); })).code, 503);
    const claim = (await store.readNativeState(receipt(1)))!;
    assert.equal(JSON.parse(claim).status, "writing");
    const expired = JSON.stringify({ ...JSON.parse(claim), expires_at: 0 });
    assert.equal(await store.replaceNativeState(receipt(1), claim, expired), true);
    assert.equal((await send(1, deny)).code, 4291);
    assert.equal((await send(1, neverWrite, "changed")).message, "EVENT_CONFLICT");
    assert.equal((await send(1, async () => value("retry"))).code, 0);
    assert.equal(await store.replaceNativeState(receipt(1), claim, null), false);

    // Completed legacy receipts still replay. An interrupted upgrade can
    // resume immediately even when the former lease deadline is in the future.
    await store.insertNativeState(receipt(2), JSON.stringify({
      fingerprint, status: "committed", record_id: channel === "chat" ? "old" : undefined, result: value("old"),
    }));
    assert.deepEqual(((await send(2, neverWrite)).data as { result: unknown }).result, value("old"));
    await store.insertNativeState(receipt(3), JSON.stringify({ fingerprint, status: "in_progress", expires_at: Date.now() + 60000 }));
    assert.equal((await send(3, neverWrite, "different")).code, 409);
    assert.equal((await send(3, async () => value("new"))).code, 0);
    assert.deepEqual(((await send(3, neverWrite)).data as { result: unknown }).result, value("new"));
    for (const [index, raw] of ['{', JSON.stringify({ fingerprint }), 'null'].entries()) {
      await store.insertNativeState(receipt(index + 4), raw);
      assert.equal((await send(index + 4, neverWrite)).message, "INVALID_RECEIPT_STATE");
      assert.equal(await store.readNativeState(receipt(index + 4)), raw);
    }
  }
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
    console.log("PASS SQLite receipts, contention, replay, immediate retry, quota rejection and reopen");
    if (process.argv.includes("--mongo")) {
      const { MongoMemoryServer } = await import("mongodb-memory-server");
      const { MongoClient } = await import("mongodb");
      const { MongoMetadataStore } = await import("../src/metadata/store/mongodb-adapter.js");
      const server = await MongoMemoryServer.create({ instance: { launchTimeout: 90_000 } });
      const client = new MongoClient(server.getUri());
      try {
        await client.connect();
        const mongo = new MongoMetadataStore(client, "agy_test", { ownsClient: false, useTransactions: false });
        await check(mongo);
        console.log("PASS MongoDB receipts, contention, replay, immediate retry, quota rejection");
      } finally { await client.close(); await server.stop(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
