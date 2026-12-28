import { describe, expect, it, vi } from "vitest";
import { MongoFSBackend } from "./mongo-fs-backend.js";

function matches(value: Record<string, unknown>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    if (expected && typeof expected === "object" && "$exists" in expected) {
      return (value[key] !== undefined) === expected.$exists;
    }
    if (expected && typeof expected === "object" && "$ne" in expected) {
      return value[key] !== expected.$ne;
    }
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.includes(value[key]);
    }
    if (expected && typeof expected === "object" && "$lt" in expected) {
      const actual = value[key];
      return typeof actual === "number" && actual < expected.$lt;
    }
    return value[key] === expected;
  });
}

class FakeCollection {
  docs: Record<string, any>[] = [];
  failNextInsert = false;
  beforeQuery?: () => Promise<void>;

  async createIndex() {}

  async dropIndex() {}

  async deleteOne(filter: Record<string, any>) {
    const index = this.docs.findIndex((doc) => matches(doc, filter));
    if (index !== -1) this.docs.splice(index, 1);
  }

  async deleteMany(filter: Record<string, any>) {
    this.docs = this.docs.filter((doc) => !matches(doc, filter));
    return { deletedCount: 0 };
  }

  async insertOne(doc: Record<string, any>) {
    if (this.docs.some((existing) => existing._id === doc._id)) {
      throw Object.assign(new Error("duplicate key"), { code: 11000 });
    }
    this.docs.push(doc);
  }

  async insertMany(docs: Record<string, any>[]) {
    // Ordered inserts stop at the first duplicate, leaving earlier writes intact.
    for (const doc of docs) await this.insertOne(doc);
    if (this.failNextInsert) {
      this.failNextInsert = false;
      throw new Error("simulated chunk insert interruption");
    }
    return { insertedCount: docs.length };
  }

  async updateOne(
    filter: Record<string, any>,
    update: Record<string, any>,
    opts?: { upsert?: boolean },
  ) {
    let doc = this.docs.find((candidate) => matches(candidate, filter));
    if (!doc && opts?.upsert) {
      const inserted = { ...(update.$setOnInsert ?? {}), ...filter };
      this.docs.push(inserted);
      doc = inserted;
    }
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(doc, update.$set ?? {});
    for (const [key, amount] of Object.entries(update.$inc ?? {})) {
      doc[key] = ((doc[key] as number | undefined) ?? 0) + (amount as number);
    }
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async findOne(filter: Record<string, any>) {
    const doc = this.docs.find((candidate) => matches(candidate, filter));
    // Like MongoDB, return a snapshot unaffected by subsequent updates.
    return doc ? { ...doc } : null;
  }

  find(filter: Record<string, any>) {
    return {
      sort: (order: { seq: number }) => ({
        toArray: async () => {
          await this.beforeQuery?.();
          return this.docs.filter((doc) => matches(doc, filter))
            .sort((a, b) => (a.seq - b.seq) * order.seq);
        },
      }),
    };
  }
}

class FakeDb {
  objects = new FakeCollection();
  chunks = new FakeCollection();

  collection(name: string) {
    if (name === "fs_objects") return this.objects;
    if (name === "fs_chunks") return this.chunks;
    throw new Error(`unexpected collection ${name}`);
  }
}

describe("MongoFSBackend atomic replacement", () => {
  it("keeps the committed object when a replacement chunk write is interrupted", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    await backend.putObject("state.json", "old-valid");

    db.chunks.failNextInsert = true;
    await expect(backend.putObject("state.json", "new-value")).rejects.toThrow(
      "simulated chunk insert interruption",
    );

    const current = await backend.getObject("state.json");
    expect(current?.content.toString()).toBe("old-valid");
  });

  it("continues to read legacy objects without a generation", async () => {
    const db = new FakeDb();
    db.objects.docs.push({
      _id: "legacy.json",
      size: 11,
      version: 1,
      nextSeq: 1,
      updatedAt: new Date(),
    });
    db.chunks.docs.push({
      _id: "legacy.json 0",
      key: "legacy.json",
      seq: 0,
      data: Buffer.from("legacy-data"),
      createdAt: new Date(),
    });
    const backend = new MongoFSBackend({ db: db as any });

    const current = await backend.getObject("legacy.json");
    expect(current?.content.toString()).toBe("legacy-data");
    await backend.appendObject("legacy.json", "-tail");
    expect((await backend.getObject("legacy.json"))?.content.toString()).toBe("legacy-data-tail");
  });

  it("appends to the committed generation", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    await backend.putObject("state.json", "hello");
    await backend.appendObject("state.json", "-world");

    const current = await backend.getObject("state.json");
    expect(current?.content.toString()).toBe("hello-world");
  });

  it.each([false, true])("keeps both appends after a stale read (missing key: %s)", async (missing) => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    const key = "events.jsonl";
    if (!missing) await backend.putObject(key, "start\n");

    // Pause the second writer after it reads the old tail (or no object yet).
    const read = db.objects.findOne.bind(db.objects);
    vi.spyOn(db.objects, "findOne").mockImplementationOnce(async (filter) => {
      const snapshot = await read(filter);
      await backend.appendObject(key, "first\n");
      return snapshot;
    });
    await backend.appendObject(key, "second\n");

    const expected = (missing ? "" : "start\n") + "first\nsecond\n";
    expect((await backend.getObject(key))?.content.toString()).toBe(expected);
    expect(db.chunks.docs).toHaveLength(missing ? 2 : 3);
  });

  it("does not discard the first append if its metadata acknowledgement is lost", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    const insert = db.objects.insertOne.bind(db.objects);
    vi.spyOn(db.objects, "insertOne").mockImplementationOnce(async (doc) => {
      await insert(doc);
      throw new Error("lost acknowledgement");
    });

    await expect(backend.appendObject("events.jsonl", "first\n")).rejects.toThrow("lost acknowledgement");
    expect((await backend.getObject("events.jsonl"))?.content.toString()).toBe("first\n");
  });

  it("fails after bounded conflicts without deleting an acknowledged append", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    const key = "events.jsonl";
    await backend.putObject(key, "start\n");
    const stale = await db.objects.findOne({ _id: key });
    await backend.appendObject(key, "confirmed\n");

    const reads = vi.spyOn(db.objects, "findOne").mockResolvedValue(stale);
    await expect(backend.appendObject(key, "blocked\n")).rejects.toThrow(/concurrent/i);
    expect(reads).toHaveBeenCalledTimes(3);
    reads.mockRestore();
    expect((await backend.getObject(key))?.content.toString()).toBe("start\nconfirmed\n");
  });

  it.each([false, true])("does not publish an interrupted append (missing key: %s)", async (missing) => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    if (!missing) await backend.putObject("state.json", "old-valid");

    db.chunks.failNextInsert = true;
    await expect(backend.appendObject("state.json", "-new")).rejects.toThrow(
      "simulated chunk insert interruption",
    );

    const current = await backend.getObject("state.json");
    if (missing) expect(current).toBeNull();
    else expect(current?.content.toString()).toBe("old-valid");
    await backend.appendObject("state.json", "-retry");
    expect((await backend.getObject("state.json"))?.content.toString()).toBe(
      missing ? "-retry" : "old-valid-retry",
    );
  });

  it("reads the replacement when a writer retires chunks after the metadata read", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    await backend.putObject("state.json", "old");
    db.chunks.beforeQuery = async () => {
      db.chunks.beforeQuery = undefined;
      await backend.putObject("state.json", "updated", { contentType: "text/plain" });
    };

    const object = await backend.getObject("state.json");
    expect(object?.content.toString()).toBe("updated");
    expect(object).toMatchObject({ size: 7, contentType: "text/plain" });
  });

  it.each([false, true])("handles a concurrent delete (recreate at version 1: %s)", async (recreate) => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    await backend.putObject("state.json", "old");
    db.chunks.beforeQuery = async () => {
      db.chunks.beforeQuery = undefined;
      await backend.deleteObject("state.json");
      if (recreate) await backend.putObject("state.json", "new");
    };

    const object = await backend.getObject("state.json");
    if (recreate) expect(object?.content.toString()).toBe("new");
    else expect(object).toBeNull();
  });

  it("bounds retries when both generations are replaced during a read", async () => {
    const db = new FakeDb();
    const backend = new MongoFSBackend({ db: db as any });
    await backend.putObject("state.json", "old");
    const replace = () => backend.putObject("state.json", "new");
    const overlap = vi.fn().mockImplementationOnce(replace).mockImplementationOnce(replace);
    db.chunks.beforeQuery = overlap;

    await expect(backend.getObject("state.json")).rejects.toThrow(/concurrent/i);
    expect(overlap).toHaveBeenCalledTimes(2);
  });

  it("rejects metadata whose committed chunks are missing or truncated", async () => {
    const db = new FakeDb();
    db.objects.docs.push({
      _id: "corrupt.json",
      size: 11,
      version: 1,
      nextSeq: 1,
      updatedAt: new Date(),
    });
    const backend = new MongoFSBackend({ db: db as any });

    const reads = vi.spyOn(db.chunks, "find");
    await expect(backend.getObject("corrupt.json")).rejects.toThrow(
      "object corrupt.json is corrupt",
    );
    expect(reads).toHaveBeenCalledOnce();
  });
});
