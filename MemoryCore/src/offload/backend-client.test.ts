import { afterEach, describe, expect, it } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { BackendClient } from "./backend-client.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

let server: http.Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

// Backend 返回的中文 summary 在 TCP 分包时可能把一个三字节字符切成两段
describe("BackendClient response decoding", () => {
  it("keeps a CJK character whose UTF-8 bytes arrive in separate chunks", async () => {
    const payload = Buffer.from(JSON.stringify({ insertedId: "会话摘要" }), "utf8");
    // 在 "会" (E4 BC 9A) 的中间切开
    const cut = payload.indexOf(0xe4) + 1;

    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write(payload.subarray(0, cut));
      setTimeout(() => res.end(payload.subarray(cut)), 20);
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const client = new BackendClient(`http://127.0.0.1:${port}`, logger);
    const resp = await client.storeState({});
    expect(resp.insertedId).toBe("会话摘要");
  });
});
