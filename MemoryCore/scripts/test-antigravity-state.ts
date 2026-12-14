import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_LEASE_MS, nativeCapture } from "../src/gateway/antigravity.js";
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
  const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const bindingKey = hash(["antigravity", "instance", "u", body.session_id]);
  let time = Date.now();
  for (const step of [1, 2]) {
    const next = { ...body, event: { ...body.event, step } };
    let persisted = 0;
    const attempt = (writer: () => Promise<string>) =>
      nativeCapture("append", next, "key", "instance", "trace", metadata, writer, () => time);
    const crash = async () => {
      if (step === 2) persisted++;
      throw Error("simulated crash before receipt commit");
    };
    assert.equal((await attempt(crash)).code, 503);
    const blocked = await attempt(write);
    assert.equal(blocked.message, "IN_PROGRESS");
    assert.equal((blocked.data as { retry_after_ms: number }).retry_after_ms, CAPTURE_LEASE_MS);
    const changed = { ...next, event: { ...next.event, content: "different" } };
    assert.equal((await nativeCapture("append", changed, "key", "instance", "trace", metadata, write)).message, "EVENT_CONFLICT");
    time += CAPTURE_LEASE_MS;
    const recover = async () => "msg-" + ++persisted;
    const retries = await Promise.all(Array.from({ length: 12 }, () => attempt(recover)));
    const first = retries.filter(r => (r.data as {duplicate?: boolean})?.duplicate === false);
    assert.equal(first.length, 1);
    assert.equal(persisted, step);
    const again = (await attempt(recover)).data as {duplicate: boolean; record_id: string};
    assert.deepEqual([again.duplicate, again.record_id], [true, "msg-" + step]);
  }
  // A stale lease holder cannot overwrite the replacement's result.
  const overlap = { ...body, event: { ...body.event, step: 3 } };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string>();
  const stale = nativeCapture("append", overlap, "key", "instance", "trace", metadata, async () => {
    entered.resolve();
    return release.promise;
  }, () => time);
  await entered.promise;
  time += CAPTURE_LEASE_MS;
  const newer = () => nativeCapture("append", overlap, "key", "instance", "trace", metadata, write, () => time);
  assert.equal((await newer()).code, 0);
  release.resolve("late-id");
  assert.equal((await stale).message, "LEASE_LOST");
  assert.equal(((await newer()).data as {record_id: string}).record_id, "msg-1");

  for (const [step, status] of ["confirmed", "committed", "uncertain", "writing"].entries()) {
    const pos = 10 + step;
    const receipt = hash(["chat", bindingKey, pos, 0]);
    const fingerprint = hash([body.event.role, body.event.content]);
    const accepted = status === "confirmed" || status === "committed";
    await store.insertNativeState(receipt, JSON.stringify({ fingerprint, status, record_id: accepted ? "legacy" : undefined }));
    const legacy = () => nativeCapture("append", { ...body, event: { ...body.event, step: pos } },
      "key", "instance", "trace", metadata, write, () => time);
    const before = calls;
    if (accepted) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const data = (await legacy()).data as { record_id: string; result: string; duplicate: boolean };
        assert.deepEqual([data.record_id, data.result, data.duplicate], ["legacy", "legacy", true]);
      }
      assert.equal(calls, before);
    } else {
      assert.equal((await legacy()).message, "IN_PROGRESS");
      time += CAPTURE_LEASE_MS - 1;
      assert.equal((await legacy()).message, "IN_PROGRESS");
      assert.equal(calls, before);
      time++;
      assert.equal((await legacy()).code, 0);
      assert.equal(calls, before + 1);
    }
    assert.equal(JSON.parse((await store.readNativeState(receipt))!).status, "committed");
  }
  const fingerprint = hash([body.event.role, body.event.content]);
  for (const channel of ["chat", "skill"]) {
    for (const [index, raw] of ['{', JSON.stringify({ fingerprint, status: "committed" })].entries()) {
      const step = 20 + index;
      const damaged = hash([channel, bindingKey, step, 0]);
      await store.insertNativeState(damaged, raw);
      for (const op of ["append", "status"] as const) {
        const broken = await nativeCapture(op, { ...body, channel, event: { ...body.event, step } },
          "key", "instance", "trace", metadata, async () => assert.fail("must not rewrite a damaged receipt"));
        assert.equal(broken.message, "INVALID_RECEIPT_STATE");
      }
      assert.equal(await store.readNativeState(damaged), raw);
    }
  }
  const conflict = await nativeCapture("bind", { ...body, agent_id: "b" }, "key", "instance", "trace", metadata, write);
  assert.equal(conflict.code, 409);
}

// Model old successful writes without sleeping for a day. Retention applies
// only at commit, never to the binding or the outstanding claim.
async function retention(store: IMetadataStore) {
  const metadata = { nativeState: store, verifyAuth: async () => ({ user_id: "u", status: "active" }),
    canCaptureNativeSession: async () => true } as unknown as MetadataService;
  const session_id = "agy-" + randomUUID();
  const body = { user_id: "u", team_id: "t", agent_id: "a", session_id };
  const key = createHash("sha256").update(JSON.stringify(["antigravity", "i", "u", session_id])).digest("hex");
  const send = (step: number) => nativeCapture("append", { ...body,
    event: { step, fragment: 0, role: "user", content: "test" } },
    "key", "i", "trace", metadata, async () => {
      if (step === 2) throw Error("interrupted");
      return "record";
    }, () => Date.now() - 2 * 86_400_000);
  const initial = process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS;
  try {
    delete process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS;
    assert.equal((await send(0)).code, 0);
    process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS = "1";
    assert.equal((await send(1)).code, 0);
    assert.equal((await send(2)).code, 503);
  } finally {
    if (initial === undefined) delete process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS;
    else process.env.TDAI_NATIVE_RECEIPT_RETENTION_DAYS = initial;
  }
  const receipt = (step: number) => createHash("sha256").update(JSON.stringify(["chat", key, step, 0])).digest("hex");
  return async (db: IMetadataStore) => {
    assert.notEqual(await db.readNativeState(key), null);
    assert.notEqual(await db.readNativeState(receipt(0)), null);
    assert.notEqual(await db.readNativeState(receipt(2)), null);
    return await db.readNativeState(receipt(1)) === null;
  };
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "agy-receipts-"));
  try {
    const path = join(dir, "state.sqlite");
    const old = new DatabaseSync(path);
    old.exec("CREATE TABLE meta_native_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    old.prepare("INSERT INTO meta_native_state VALUES (?,?)").run("prior", "legacy");
    old.close();
    const sqlite = new SqliteMetadataStore(path);
    let expired: Awaited<ReturnType<typeof retention>>;
    try {
      await check(sqlite);
      expired = await retention(sqlite);
      assert.equal(sqlite.insertNativeState("reopen", "confirmed"), true);
    } finally { sqlite.close(); }
    const reopened = new SqliteMetadataStore(path);
    try {
      reopened.init();
      reopened.insertNativeState("trigger-sweep", "new");
      assert.ok(await expired(reopened));
      assert.equal(reopened.readNativeState("prior"), "legacy");
      const audit = new DatabaseSync(path, { readOnly: true });
      try {
        const stamp = audit.prepare("SELECT created_at_ms FROM meta_native_state WHERE key = ?").get("reopen");
        assert.equal(typeof stamp?.created_at_ms, "number");
      } finally { audit.close(); }
      assert.equal(reopened.readNativeState("reopen"), "confirmed");
    } finally { reopened.close(); }
    console.log("PASS SQLite receipts, contention, lease TTL, opt-in cleanup, crash windows, migration and reopen");
    if (process.argv.includes("--mongo")) {
      const { MongoMemoryServer } = await import("mongodb-memory-server");
      const { MongoClient } = await import("mongodb");
      const { MongoMetadataStore } = await import("../src/metadata/store/mongodb-adapter.js");
      const server = await MongoMemoryServer.create({ instance: { launchTimeout: 90_000, args: ["--setParameter", "ttlMonitorSleepSecs=1"] } });
      const client = new MongoClient(server.getUri());
      try {
        await client.connect();
        const mongo = new MongoMetadataStore(client, "agy_test", { ownsClient: false, useTransactions: false });
        await check(mongo);
        const cleaned = await retention(mongo);
        for (let i = 0; i < 60 && !await cleaned(mongo); i++) await delay(200);
        assert.ok(await cleaned(mongo));
        console.log("PASS MongoDB receipts, contention, lease TTL, opt-in cleanup, crash windows, migration");
      } finally { await client.close(); await server.stop(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
