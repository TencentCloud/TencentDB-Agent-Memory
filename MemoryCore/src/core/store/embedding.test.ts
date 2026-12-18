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

    await expect(service.embedBatch(["login", "release"])).rejects.toThrow(
      /invalid response indexes \[0,0\] for 2 inputs/i,
    );
  });

  it.each([
    { name: "zero-based", indexes: [1, 0] },
    { name: "one-based", indexes: [2, 1] },
    { name: "sparse", indexes: [9, 3] },
  ])("returns out-of-order $name results in input order", async ({ indexes }) => {
    vi.stubGlobal("fetch", async () => Response.json({
      data: [
        { index: indexes[0], embedding: [0, 1] },
        { index: indexes[1], embedding: [1, 0] },
      ],
    }));

    await expect(service.embedBatch(["login", "release"])).resolves.toEqual([
      new Float32Array([1, 0]),
      new Float32Array([0, 1]),
    ]);
  });

  it.each([0.5, "1", null, undefined])("rejects a non-integer index %s", async (index) => {
    vi.stubGlobal("fetch", async () => Response.json({
      data: [
        { index: 0, embedding: [1, 0] },
        { index, embedding: [0, 1] },
      ],
    }));

    await expect(service.embedBatch(["login", "release"])).rejects.toThrow(/invalid response indexes/i);
  });
});
