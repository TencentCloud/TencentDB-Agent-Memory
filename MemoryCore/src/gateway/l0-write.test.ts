import { expect, it, vi } from "vitest";
import type { L0Record } from "../core/store/types.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { handleConversationAdd, type V2RouterDeps } from "./v2-router.js";
import type { V2AuthContext } from "./v2-schemas.js";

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
    const notifyPipeline = vi.fn();
    const deps = { getStore: () => db, getEmbedding: () => undefined, notifyPipeline,
      logger: { warn: vi.fn() } } as unknown as V2RouterDeps;
    const send = () => handleConversationAdd({
      session_id: "s", messages: ["first", "second"].map(content => ({ role: "user", content })),
    }, { serviceId: "test" } as V2AuthContext, "request", deps);
    expect(await send()).toMatchObject({ code: 503, message: "L0_WRITE_UNCONFIRMED" });
    expect(db.countL0()).toBe(0);
    expect(notifyPipeline).not.toHaveBeenCalled();
    for (const count of [2, 4]) {
      expect((await send()).code).toBe(0);
      expect(db.countL0()).toBe(count);
    }
  } finally { db.close(); }
});
