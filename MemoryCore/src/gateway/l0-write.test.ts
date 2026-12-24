import { expect, it, vi } from "vitest";
import { MongoMemoryStore } from "../core/store/mongodb/memory-store.js";
import { TcvdbMemoryStore } from "../core/store/tcvdb/memory-store.js";
import type { IMemoryStore, L0Record } from "../core/store/types.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { handleConversationAdd, type V2RouterDeps } from "./v2-router.js";
import { resolveIsolation, type V2AuthContext } from "./v2-schemas.js";

function conversation(store: IMemoryStore, body: { session_id?: string } = { session_id: "s" }) {
  const notifyPipeline = vi.fn();
  const warn = vi.fn();
  const deps = { getStore: () => store, getEmbedding: () => undefined, notifyPipeline,
    requestIsolation: resolveIsolation(body, { "x-tdai-session-id": "header-session" }).ctx,
    logger: { warn } } as unknown as V2RouterDeps;
  const send = () => handleConversationAdd({
    ...body, messages: ["first", "second"].map(content => ({ role: "user", content })),
  }, { serviceId: "test" } as V2AuthContext, "request", deps);
  return { send, notifyPipeline, warn };
}

it.each(["single", "short batch", "throwing batch"])("removes the failed prefix before retry (%s)", async mode => {
  const db = new VectorStore(":memory:", 0);
  try {
    await db.init();
    const write = db.upsertL0.bind(db);
    const upsert = vi.spyOn(db, "upsertL0");
    if (mode === "single") upsert.mockImplementationOnce(write).mockReturnValueOnce(false);
    else Object.assign(db, {
      insertL0Batch: vi.fn().mockImplementationOnce(([first]: L0Record[]) => {
        write(first, undefined);
        if (mode === "throwing batch") throw new Error("interrupted");
        return 1;
      }).mockImplementation((records: L0Record[]) => records.filter(record => write(record, undefined)).length),
    });
    // With only a session header, the stored session defaults to "default".
    const { send, notifyPipeline, warn } = conversation(db, {});
    expect(await send()).toMatchObject({ code: 503, message: "L0_WRITE_UNCONFIRMED" });
    if (mode === "throwing batch") {
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/confirmed=0.*attempted=2.*interrupted/));
    }
    expect(db.countL0()).toBe(0);
    expect(notifyPipeline).not.toHaveBeenCalled();
    for (const count of [2, 4]) {
      expect((await send()).code).toBe(0);
      expect(db.countL0()).toBe(count);
    }
  } finally { db.close(); }
});

it("warns when a batch throws and cleanup returns false", async () => {
  const store = {
    insertL0Batch: async () => { throw new Error("interrupted"); },
    deleteL0: () => false,
  } as unknown as IMemoryStore;
  const { send, warn } = conversation(store);
  expect((await send()).code).toBe(503);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/L0 cleanup unconfirmed.*removed=0 confirmed=0.*not removed/));
});

it("returns 503 when degraded TCVDB cannot write L0", async () => {
  const store: TcvdbMemoryStore = Object.create(TcvdbMemoryStore.prototype);
  Object.assign(store, { degraded: true });
  const upsert = vi.spyOn(store, "upsertL0");
  const { send, notifyPipeline } = conversation(store);
  expect(await send()).toMatchObject({ code: 503, message: "L0_WRITE_UNCONFIRMED" });
  expect(upsert).toHaveResolvedWith(false);
  expect(notifyPipeline).not.toHaveBeenCalled();
});

it("rejects an unacknowledged MongoDB batch and identifies failed cleanup", async () => {
  const store: MongoMemoryStore = Object.create(MongoMemoryStore.prototype);
  const deleteOne = vi.fn().mockRejectedValueOnce(new Error("delete failed")).mockResolvedValue({ deletedCount: 0 });
  const insertMany = async () => ({ acknowledged: false, insertedCount: 2 });
  Object.assign(store, { coll: async () => ({ insertMany, deleteOne }) });
  const insert = vi.spyOn(store, "insertL0Batch");
  const { send, notifyPipeline, warn } = conversation(store);
  expect(await send()).toMatchObject({ code: 503, message: "L0_WRITE_UNCONFIRMED" });
  expect(insert).toHaveResolvedWith(0);
  expect(notifyPipeline).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("removed=0 confirmed=0"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(deleteOne.mock.calls[0][0]._id + ": delete failed"));
});
