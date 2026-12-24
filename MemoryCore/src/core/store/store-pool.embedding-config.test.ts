import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryTdaiConfig } from "../../config.js";
import { StorePool } from "./store-pool.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function memoryConfig(sendDimensions: boolean | undefined): MemoryTdaiConfig {
  return {
    embedding: {
      enabled: true,
      provider: "openai",
      baseUrl: "https://embedding.example.test/v1",
      apiKey: "test-key",
      model: "test-model",
      dimensions: 2560,
      sendDimensions,
      maxInputChars: 8000,
    },
    bm25: { enabled: false },
  } as unknown as MemoryTdaiConfig;
}

async function requestBody(sendDimensions: boolean | undefined): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(path.join(tmpdir(), "store-pool-"));
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: [{ embedding: [0.1, 0.2], index: 0 }] }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const pool = new StorePool({ mode: "sqlite", memoryCfg: memoryConfig(sendDimensions), dataDir: dir, logger });
    const { embedding } = await pool.getStore("default", null);
    await embedding.embed("hello");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1] && ((fetchMock.mock.calls[0] as [string, { body: string }])[1]).body));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("StorePool sqlite embedding configuration", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the dimensions parameter out of the request when sendDimensions is false", async () => {
    const body = await requestBody(false);
    expect(body).not.toHaveProperty("dimensions");
    expect(body.model).toBe("test-model");
  });

  it("sends the dimensions parameter by default", async () => {
    const body = await requestBody(undefined);
    expect(body.dimensions).toBe(2560);
  });
});
