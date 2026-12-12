import { expect, it } from "vitest";
import { buildCodexUpstreamHeaders } from "../codex.js";

it("lets fetch negotiate compression for Codex SSE independently of the client (#2087)", () => {
  const headers = buildCodexUpstreamHeaders(new Headers({
    "Accept-Encoding": "zstd,gzip",
    Accept: "text/event-stream",
    Authorization: "Bearer client",
  }), "");

  expect(headers).not.toHaveProperty("accept-encoding");
  expect(headers.accept).toBe("text/event-stream");
  expect(headers.authorization).toBe("Bearer client");
});

it("preserves the upstream credential override for clients without Accept-Encoding", () => {
  const headers = buildCodexUpstreamHeaders(new Headers({
    Authorization: "Bearer client",
    "x-api-key": "client",
  }), "upstream");

  expect(headers.authorization).toBe("Bearer upstream");
  expect(headers).not.toHaveProperty("x-api-key");
  expect(headers).not.toHaveProperty("accept-encoding");
});
