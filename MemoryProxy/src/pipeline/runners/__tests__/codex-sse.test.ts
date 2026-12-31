import { once } from "node:events";
import { createServer } from "node:http";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../config.js";
import { __primeCacheForTests, clearCache } from "../../../instance-upstream-cache.js";
import { runCodexPipeline } from "../codex.js";

it("forwards negotiated, chunked Codex SSE as UTF-8 through [DONE] (#2087)", async () => {
  const events = 'data: {"type":"response.output_text.delta","delta":"中文"}\n\ndata: [DONE]\n\n';
  const server = createServer((req, res) => {
    req.resume();
    const zstd = req.headers["accept-encoding"]?.includes("zstd");
    const body = zstd ? zstdCompressSync(events) : gzipSync(events);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Content-Encoding": zstd ? "zstd" : "gzip",
      "Transfer-Encoding": "chunked",
    });
    res.write(body.subarray(0, 5));
    res.end(body.subarray(5));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const url = `http://127.0.0.1:${address.port}`;
    const config = { ...DEFAULT_CONFIG, upstream: { url, apiKey: "", agents: {} } };
    __primeCacheForTests("default", []);
    const app = new Hono();
    app.post("/codex/default/responses", (c) => runCodexPipeline(c, config));
    const response = await app.request("/codex/default/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept-Encoding": "zstd,gzip",
        // Use the shared forwarding path without interactive session setup.
        "x-openai-memgen-request": "true",
      },
      body: JSON.stringify({ model: "gpt-5", stream: true, input: [] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.has("content-encoding")).toBe(false);
    expect(new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer())).toBe(events);
  } finally {
    clearCache();
    server.close();
    server.closeAllConnections();
  }
});
