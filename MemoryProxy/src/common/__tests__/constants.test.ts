import { describe, expect, it } from "vitest";
import {
  copyRequestHeaders,
  SKIP_REQUEST_HEADERS_HOP_BY_HOP,
  SKIP_REQUEST_HEADERS_WITH_INTERNAL,
} from "../constants.js";

function clientHeaders(): Headers {
  return new Headers({
    "Content-Type": "application/json",
    Authorization: "Bearer sk-test",
    Expect: "100-continue",
    Host: "proxy.local",
    Connection: "keep-alive",
    "Transfer-Encoding": "chunked",
    "x-tdai-user-key": "sk-mem-secret",
  });
}

describe("copyRequestHeaders", () => {
  it("drops Expect so undici can forward the request", () => {
    const headers = copyRequestHeaders(clientHeaders(), SKIP_REQUEST_HEADERS_HOP_BY_HOP);

    expect(headers.Expect).toBeUndefined();
    expect(headers.expect).toBeUndefined();
  });

  it("keeps end-to-end headers", () => {
    const headers = copyRequestHeaders(clientHeaders(), SKIP_REQUEST_HEADERS_HOP_BY_HOP);

    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toBe("Bearer sk-test");
  });

  it("drops hop-by-hop headers for both skip sets", () => {
    for (const skip of [SKIP_REQUEST_HEADERS_HOP_BY_HOP, SKIP_REQUEST_HEADERS_WITH_INTERNAL]) {
      const headers = copyRequestHeaders(clientHeaders(), skip);

      expect(headers.Host).toBeUndefined();
      expect(headers.Connection).toBeUndefined();
      expect(headers["Transfer-Encoding"]).toBeUndefined();
      expect(headers.Expect).toBeUndefined();
    }
  });

  it("strips the proxy internal identity header only in the internal set", () => {
    const withInternal = copyRequestHeaders(clientHeaders(), SKIP_REQUEST_HEADERS_WITH_INTERNAL);
    const hopByHop = copyRequestHeaders(clientHeaders(), SKIP_REQUEST_HEADERS_HOP_BY_HOP);

    expect(withInternal["x-tdai-user-key"]).toBeUndefined();
    expect(hopByHop["x-tdai-user-key"]).toBe("sk-mem-secret");
  });
});
