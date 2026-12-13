import { describe, expect, it, vi } from "vitest";
import { OpenAIEmbeddingService } from "./embedding.js";

describe("OpenAIEmbeddingService batch response indexes", () => {
  const service = new OpenAIEmbeddingService({
    provider: "openai",
    baseUrl: "https://example.test/v1",
    apiKey: "test-key",
    model: "test-model",
    dimensions: 2,
  });

  it("rejects duplicate indexes even when the result count matches", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      data: [
        { index: 0, embedding: [1, 0] },
        { index: 0, embedding: [0, 1] },
      ],
    }));

    await expect(service.embedBatch(["login", "release"])).rejects.toThrow(/invalid response indexes/i);
  });

  it("returns valid out-of-order results in the original input order", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      data: [
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ],
    }));

    await expect(service.embedBatch(["login", "release"])).resolves.toEqual([
      new Float32Array([1, 0]),
      new Float32Array([0, 1]),
    ]);
  });
});
