/**
 * Regression test for https://github.com/TencentCloud/TencentDB-Agent-Memory/issues/783
 *
 * tsdown emits `.mjs` files (format "esm" + fixedExtension) to dist/, but the
 * package `main` and the bin launchers still pointed at `dist/server.js` /
 * `dist/mcp/server.js`, which are never produced. Derive the emitted output
 * paths from tsdown.config.ts and assert that every package entrypoint points
 * at one of them.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import pkg from "../package.json";
import tsdownConfig from "../tsdown.config.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = tsdownConfig as unknown as {
  entry: string | string[];
  outDir?: string;
  format?: string;
  fixedExtension?: boolean;
};

const entries = Array.isArray(config.entry) ? config.entry : [config.entry];
const outDir = (config.outDir ?? "./dist").replace(/^\.\//, "").replace(/\/+$/, "");

function commonDir(dirs: string[]): string {
  const split = dirs.map((d) => d.split("/"));
  const prefix: string[] = [];
  for (let i = 0; i < Math.min(...split.map((s) => s.length)); i++) {
    const segment = split[0]?.[i];
    if (split.every((s) => s[i] === segment)) prefix.push(segment as string);
    else break;
  }
  return prefix.join("/");
}

// tsdown strips the common source root (src/) from entry paths in the output.
const sourceRoot = commonDir(entries.map((e) => path.posix.dirname(e.replace(/^\.\//, ""))));

function emittedPath(entry: string): string {
  const rel = path.posix.relative(sourceRoot, entry.replace(/^\.\//, "")).replace(/\.[^./]+$/, "");
  // tsdown appends `.mjs` for ESM output when fixedExtension is enabled,
  // otherwise `.js` (matching the package's "type": "module").
  const ext = config.format === "esm" && config.fixedExtension ? ".mjs" : ".js";
  return `${outDir}/${rel}${ext}`;
}

const emitted = new Set(entries.map(emittedPath));

const binEntryFiles = Object.values(pkg.bin as Record<string, string>);

function importedTargets(binFile: string): string[] {
  const source = readFileSync(path.join(root, binFile), "utf8");
  const targets: string[] = [];
  // Both bare `import "../dist/x.mjs"` and `import { x } from "../dist/x.mjs"`.
  for (const match of source.matchAll(/^import\s+(?:[^"']*\sfrom\s+)?["']([^"']+)["']/gm)) {
    const specifier = match[1] as string;
    if (!specifier.startsWith(".")) continue; // only local build outputs
    targets.push(path.posix.normalize(path.posix.join(path.posix.dirname(binFile), specifier)));
  }
  return targets;
}

describe("Knowledge package entrypoints (#783)", () => {
  it("uses an ESM fixed-extension build, so emitted files end with .mjs", () => {
    expect(config.format).toBe("esm");
    expect(config.fixedExtension).toBe(true);
    expect([...emitted].every((f) => f.endsWith(".mjs"))).toBe(true);
  });

  it("package main points at a file tsdown actually emits", () => {
    const main = (pkg.main ?? "").replace(/^\.\//, "");
    expect(emitted.has(main)).toBe(true);
  });

  it("bin launchers exist and import files tsdown actually emits", () => {
    expect(binEntryFiles.length).toBeGreaterThan(0);
    for (const binFile of binEntryFiles) {
      expect(existsSync(path.join(root, binFile)), `${binFile} missing`).toBe(true);
      const targets = importedTargets(binFile);
      expect(targets.length, `${binFile} has no import`).toBeGreaterThan(0);
      for (const target of targets) {
        expect(emitted.has(target), `${binFile} imports missing ${target}`).toBe(true);
      }
    }
  });
});

type JsonRpcReply = {
  jsonrpc?: string;
  id?: unknown;
  result?: { serverInfo?: { name?: string } };
};

/**
 * Strict MCP clients read stdout line by line and expect every non-empty line
 * to be a JSON-RPC message. Any diagnostic text printed to stdout breaks them.
 */
function parseJsonRpcStdout(stdout: string): JsonRpcReply[] {
  const messages: JsonRpcReply[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let msg: JsonRpcReply;
    try {
      msg = JSON.parse(line) as JsonRpcReply;
    } catch {
      throw new Error(`stdout line is not valid JSON: ${JSON.stringify(line)}`);
    }
    if (msg.jsonrpc !== "2.0") {
      throw new Error(`stdout line is not a JSON-RPC 2.0 message: ${JSON.stringify(line)}`);
    }
    messages.push(msg);
  }
  return messages;
}

describe("knowledge-mcp bin launcher", () => {
  beforeAll(() => {
    // bin/mcp.mjs imports the built dist/ output; rebuild so the test always
    // exercises the current sources rather than a stale dist directory.
    execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
      cwd: root,
      stdio: "pipe",
    });
  }, 120_000);

  it("starts the stdio MCP server from bin/mcp.mjs and answers initialize", async () => {
    const child = spawn(process.execPath, [path.join(root, "bin/mcp.mjs")], {
      cwd: root,
      env: { ...process.env, KNOWLEDGE_API_URL: "http://127.0.0.1:1", LOG_LEVEL: "debug" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let exited: number | null | undefined;
    const messages: JsonRpcReply[] = [];
    let pending = "";

    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("exit", (code) => {
      exited = code;
    });

    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "entrypoints-test", version: "0.0.0" },
      },
    };
    child.stdin.write(`${JSON.stringify(request)}\n`);

    let response: JsonRpcReply;
    try {
      response = await new Promise<JsonRpcReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `MCP server did not answer initialize; exit=${String(exited)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
            ),
          );
        }, 15_000);
        const settle = () => {
          const reply = messages.find((msg) => msg.jsonrpc === "2.0" && msg.id === 1);
          if (!reply) return;
          clearTimeout(timer);
          resolve(reply);
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
          pending += chunk;
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line) as JsonRpcReply;
              if (msg.jsonrpc === "2.0") messages.push(msg);
            } catch {
              // Non-protocol stdout is rejected by parseJsonRpcStdout below.
            }
          }
          settle();
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(
            new Error(
              `bin/mcp.mjs exited with code ${String(code)} before answering initialize; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
            ),
          );
        });
      });

      // The server must stay connected on stdio instead of exiting after startup.
      expect(exited).toBeUndefined();
    } finally {
      // Always reap the child, even when the assertion or startup fails.
      if (exited === undefined) {
        child.kill();
        await new Promise<void>((resolve) => {
          const forceKill = setTimeout(() => {
            child.kill("SIGKILL");
          }, 2_000);
          child.once("exit", () => {
            clearTimeout(forceKill);
            resolve();
          });
        });
      }
    }

    // Every non-empty stdout line must be a JSON-RPC 2.0 message.
    const parsed = parseJsonRpcStdout(stdout);
    expect(parsed.filter((msg) => msg.id === 1)).toEqual([response]);
    expect(response.result?.serverInfo?.name).toBe("knowledge-mcp");
    // Diagnostics still exist, but on stderr instead of stdout.
    expect(stderr).toContain("MCP server starting");
  }, 20_000);
});
