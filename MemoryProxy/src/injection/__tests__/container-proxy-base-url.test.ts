import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PROXY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

interface MockUpstream {
  server: Server;
  port: number;
  body: Promise<Record<string, unknown>>;
}

function startMockUpstream(): Promise<MockUpstream> {
  let resolveBody!: (body: Record<string, unknown>) => void;
  const body = new Promise<Record<string, unknown>>((resolve) => {
    resolveBody = resolve;
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST") {
        // Startup connectivity check probes the upstream with GET; ignore it.
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
        return;
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      resolveBody(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "msg_e2e",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: "test-model",
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  return new Promise<MockUpstream>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, port, body });
    });
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), delay(1000)]);
  }
}

function extractSystemText(body: Record<string, unknown>): string {
  const system = body.system;
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block) => {
      if (typeof block === "string") return block;
      const text = (block as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function nonInternalIPv4Addresses(): string[] {
  const addresses: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

interface ScenarioOptions {
  externalGatewayUrl?: string;
}

interface ScenarioResult {
  port: number;
  systemText: string;
  logs: string;
}

async function runProxyScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "proxy-url-e2e-"));
  const upstream = await startMockUpstream();
  const port = await getFreePort();
  let child: ChildProcess | undefined;
  let logs = "";

  try {
    const configPath = path.join(tempDir, "config.yaml");
    const yaml = [
      "server:",
      "  host: 0.0.0.0",
      `  port: ${port}`,
      "upstream:",
      `  url: http://127.0.0.1:${upstream.port}/v1`,
      '  apiKey: "test-key"',
      "log:",
      '  file: ""',
      "  backend: noop",
      "  level: info",
      "injection:",
      "  enabled: true",
      '  injectors: ["skill"]',
      ...(options.externalGatewayUrl
        ? [`  externalGatewayUrl: ${JSON.stringify(options.externalGatewayUrl)}`]
        : []),
      "  assetReflection:",
      "    markerOptIn: false",
      "sessionInit:",
      "  enabled: false",
      "creditReport:",
      '  url: ""',
      "coreSkill:",
      "  endpoint: http://127.0.0.1:1",
      "  timeoutMs: 200",
      "",
    ].join("\n");
    await writeFile(configPath, yaml, "utf8");

    // MemoryProxy requires Node v22 (enforced in src/index.ts); run it with the
    // same interpreter that runs this test.
    child = spawn(process.execPath, ["--import", "tsx/esm", "src/index.ts", "--config", configPath], {
      cwd: PROXY_ROOT,
      env: {
        ...process.env,
        KUBERNETES_SERVICE_HOST: "10.96.0.1",
        PROXY_DATA_DIR: path.join(tempDir, "proxy-state"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8");
    });

    const healthDeadline = Date.now() + 20_000;
    let healthy = false;
    while (Date.now() < healthDeadline) {
      if (child.exitCode !== null) {
        throw new Error(`MemoryProxy exited before healthy (code=${child.exitCode})\n${logs}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // Server not accepting connections yet.
      }
      await delay(100);
    }
    if (!healthy) throw new Error(`MemoryProxy did not become healthy in 20s\n${logs}`);

    const response = await fetch(`http://127.0.0.1:${port}/claude-code/default/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-conversation-id": "container-url-e2e",
      },
      body: JSON.stringify({
        model: "test-model",
        max_tokens: 16,
        stream: false,
        system: "You are a test assistant.",
        messages: [{ role: "user", content: "hello" }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) {
      throw new Error(`MemoryProxy returned HTTP ${response.status}: ${await response.text()}\n${logs}`);
    }

    const upstreamBody = await withTimeout(
      upstream.body,
      5000,
      `mock upstream received no request\n${logs}`,
    );
    return { port, systemText: extractSystemText(upstreamBody), logs };
  } finally {
    if (child) await stopChild(child);
    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  }
}

describe("container proxyBaseUrl fallback (real MemoryProxy process)", () => {
  it("advertises a loopback proxyBaseUrl when a container marker is set and externalGatewayUrl is unset", async () => {
    const result = await runProxyScenario({});
    const expectedBase = `http://127.0.0.1:${result.port}`;

    expect(result.systemText).toContain(`${expectedBase}/skill-bridge/v3/skill`);
    expect(result.systemText).not.toContain("0.0.0.0");
    for (const address of nonInternalIPv4Addresses()) {
      expect(result.systemText).not.toContain(`http://${address}:${result.port}`);
    }
    expect(result.logs).toContain(`falling back to ${expectedBase}`);
  }, 60_000);

  it("lets explicit injection.externalGatewayUrl win over container detection", async () => {
    const externalGatewayUrl = "https://gateway.example.com";
    const result = await runProxyScenario({ externalGatewayUrl });

    expect(result.systemText).toContain(`${externalGatewayUrl}/skill-bridge/v3/skill`);
    expect(result.systemText).not.toContain(`http://127.0.0.1:${result.port}`);
    expect(result.logs).toContain(`proxyBaseUrl (from injection.externalGatewayUrl) = ${externalGatewayUrl}`);
  }, 60_000);
});
