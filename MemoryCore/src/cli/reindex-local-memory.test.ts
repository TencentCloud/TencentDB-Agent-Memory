import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { VectorStore } from "../core/store/sqlite/memory-store.js";

const cli = fileURLToPath(new URL("../../bin/reindex-local-memory.mjs", import.meta.url));
const message = "Private L0 conversation";
const memory = "Private L1 memory";
const oldVector = Float32Array.of(1, 0, 0, 0);
const newVector = Float32Array.of(0, 1, 0, 0);

describe("reindex-local-memory", () => {
  let dir: string;
  let server: Server;
  let rejectMemory: boolean;
  let responseVector: Float32Array;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "reindex-"));
    rejectMemory = false;
    responseVector = newVector;
    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { input, model, dimensions } = JSON.parse(body);
      if (model !== "new" || dimensions !== undefined || (rejectMemory && input[0] === memory)) {
        res.writeHead(400).end(`Sensitive response: ${input[0]} ${req.headers.authorization}`);
        return;
      }
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [...responseVector] }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function run({ enabled = true, allowModelChange = false, storeBackend = "sqlite" } = {}) {
    const config = join(dir, "gateway.json");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const embedding = {
      enabled, provider: "openai", model: "new", baseUrl, apiKey: "test-secret",
      dimensions: newVector.length, sendDimensions: false,
    };
    writeFileSync(config, JSON.stringify({ memory: { storeBackend, embedding } }));
    const args = [cli, "--config", config, "--data-dir", dir];
    if (allowModelChange) args.push("--allow-model-change");
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, args, {
        cwd: dir, env: { HOME: dir, LOG_PATH: dir, PATH: process.env.PATH }, timeout: 30_000,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      });
    });
  }

  function withStore(model: string, check: (store: VectorStore, needsReindex: boolean) => void) {
    const store = new VectorStore(join(dir, "vectors.db"), newVector.length);
    try {
      const { needsReindex } = store.init({ provider: "openai", model });
      expect(store.isDegraded()).toBe(false);
      check(store, needsReindex);
    } finally {
      store.close();
    }
  }

  function seed() {
    withStore("old", (store) => {
      const session = { sessionKey: "s", sessionId: "s" };
      const now = new Date().toISOString();
      expect(store.upsertL0({
        ...session, id: "msg", role: "user", messageText: message, recordedAt: now, timestamp: Date.now(),
      }, oldVector)).toBe(true);
      expect(store.upsertL1({
        ...session, id: "mem", content: memory, type: "episodic", priority: 50, scene_name: "Test",
        source_message_ids: ["msg"], timestamps: [now], createdAt: now, updatedAt: now, metadata: {},
      }, oldVector)).toBe(true);
    });
  }

  function expectIndexed(model: string, vector: Float32Array) {
    withStore(model, (store, needsReindex) => {
      expect(needsReindex).toBe(false);
      expect(store.searchL0Vector(vector)).toMatchObject([{ message_text: message, score: 1 }]);
      expect(store.searchL1Vector(vector)).toMatchObject([{ content: memory, score: 1 }]);
    });
  }

  it("rebuilds both layers after a startup has already consumed the model change", async () => {
    seed();
    withStore("new", (store, needsReindex) => {
      expect(needsReindex).toBe(true);
      expect(store.searchL0Vector(newVector)).toEqual([]);
      expect(store.searchL1Vector(newVector)).toEqual([]);
    });
    const { code, stdout, stderr } = await run();
    expect(code, stderr).toBe(0);
    expect(stdout).toContain("L1: succeeded=1 failed=0");
    expect(stdout).toContain("L0: succeeded=1 failed=0");
    expectIndexed("new", newVector);
  });

  it("reports a failed L1 request, continues with L0 and can be rerun", async () => {
    seed();
    withStore("new", (_, changed) => expect(changed).toBe(true));
    rejectMemory = true;
    const { code, stdout, stderr } = await run();
    expect(code).toBe(1);
    expect(stdout).toContain("L1: succeeded=0 failed=1");
    expect(stdout).toContain("L0: succeeded=1 failed=0");
    expect(stderr).toContain("HTTP 400");
    expect(stderr).toContain("L1 processed 1/1");
    expect(stdout + stderr).not.toMatch(/Sensitive response|Private L[01]|test-secret/);
    withStore("new", (store) => {
      expect(store.searchL1Vector(newVector)).toEqual([]);
      expect(store.searchL0Vector(newVector)).toMatchObject([{ message_text: message }]);
    });
    rejectMemory = false;
    expect((await run()).code).toBe(0);
    expectIndexed("new", newVector);
  });

  it("only replaces a different model's indexes with explicit permission", async () => {
    seed();
    const { code, stderr } = await run();
    expect(code).toBe(1);
    expect(stderr).toContain("--allow-model-change");
    expectIndexed("old", oldVector);
    expect((await run({ allowModelChange: true })).code).toBe(0);
    expectIndexed("new", newVector);
  });

  it("requires explicit replacement for legacy indexes without provider metadata", async () => {
    seed();
    withStore("old", store => store.getRawDb().exec("DROP TABLE embedding_meta"));
    const { code, stderr } = await run();
    expect(code).toBe(1);
    expect(stderr).toContain("--allow-model-change");
    expect((await run({ allowModelChange: true })).code).toBe(0);
    expectIndexed("new", newVector);
  });

  it.each([
    { stopAfter: "L1", l0Count: 0 },
    { stopAfter: "L0", l0Count: 1 },
  ])("keeps committed counts on a $stopAfter progress error", async ({ stopAfter, l0Count }) => {
    seed();
    const errors: string[] = [];
    const store = new VectorStore(join(dir, "vectors.db"), newVector.length, {
      info: () => {},
      warn: () => {},
      error: message => errors.push(message),
    });
    try {
      store.init({ provider: "openai", model: "new" });
      // Leave at least one message pending even when the first L0 write commits.
      expect(store.upsertL0({
        id: "msg-2", sessionKey: "s", sessionId: "s", role: "user", messageText: "Second message",
        recordedAt: new Date().toISOString(), timestamp: Date.now(),
      }, undefined)).toBe(true);
      const counts = await store.reindexAll(
        async () => newVector,
        (_done, _total, layer) => {
          if (layer === stopAfter) throw new Error("progress interrupted");
        },
      );
      expect(counts).toEqual({ l1Count: 1, l0Count });
      expect(errors).toContainEqual(expect.stringContaining(`L1=1, L0=${l0Count}, progress interrupted`));
    } finally {
      store.close();
    }
    withStore("new", reopened => {
      expect(reopened.searchL1Vector(newVector)).toHaveLength(1);
      expect(reopened.searchL0Vector(newVector)).toHaveLength(l0Count);
    });
    const { code, stdout } = await run();
    expect(code).toBe(0);
    expect(stdout).toContain("L0: succeeded=2 failed=0");
  });

  it("counts attempts but no successful writes when SQLite rejects transactions", async () => {
    seed();
    const store = new VectorStore(join(dir, "vectors.db"), oldVector.length);
    try {
      store.init({ provider: "openai", model: "old" });
      store.getRawDb().exec("PRAGMA query_only = ON");
      const progress: string[] = [];
      const counts = await store.reindexAll(
        async () => newVector,
        (done, total, layer) => progress.push(`${layer} ${done}/${total}`),
      );
      expect(progress).toEqual(["L1 1/1", "L0 1/1"]);
      expect(counts).toEqual({ l1Count: 0, l0Count: 0 });
    } finally {
      store.close();
    }
    expectIndexed("old", oldVector);
  });

  it("preserves existing vectors when the provider returns unusable embeddings", async () => {
    seed();
    expect((await run({ allowModelChange: true })).code).toBe(0);
    for (const vector of [new Float32Array(4), Float32Array.of(1, 0)]) {
      responseVector = vector;
      const { code, stdout } = await run();
      expect(code).toBe(1);
      expect(stdout).toContain("L1: succeeded=0 failed=1");
      expect(stdout).toContain("L0: succeeded=0 failed=1");
      expectIndexed("new", newVector);
    }
  });

  it("refuses missing databases, disabled embeddings and non-SQLite backends before writing", async () => {
    expect((await run()).code).not.toBe(0);
    expect(existsSync(join(dir, "vectors.db"))).toBe(false);
    seed();
    expect((await run({ enabled: false, allowModelChange: true })).code).not.toBe(0);
    expect((await run({ storeBackend: "mongodb", allowModelChange: true })).code).not.toBe(0);
    expectIndexed("old", oldVector);
  });
});
