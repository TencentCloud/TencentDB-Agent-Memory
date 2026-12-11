import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { V3HttpTransport } from "../src/v3/http.js";

let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

async function transportFor(handler: (res: ServerResponse) => void): Promise<V3HttpTransport> {
  server = createServer((_req, res) => handler(res));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new V3HttpTransport({
    endpoint: `http://127.0.0.1:${port}`,
    apiKey: "key",
    serviceId: "service",
    timeout: 200,
  });
}

function stallBody(status: number): (res: ServerResponse) => void {
  return (res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.write('{"code":0,');
  };
}

describe("V3HttpTransport body timeout", () => {
  it("rejects with AbortError when the body of a 200 response times out", async () => {
    const transport = await transportFor(stallBody(200));

    await expect(transport.post("/v3/test")).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps the HTTP status when the body of an error response times out", async () => {
    const transport = await transportFor(stallBody(500));

    await expect(transport.post("/v3/test")).rejects.toMatchObject({ name: "TDAMError", code: 500 });
  });

  it("still reports a complete non-JSON 200 response as TDAMError(-1)", async () => {
    const transport = await transportFor((res) => res.end("not json"));

    await expect(transport.post("/v3/test")).rejects.toMatchObject({ name: "TDAMError", code: -1 });
  });
});
