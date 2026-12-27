/**
 * Regression for #1997: a single assistant turn can contain several tool calls
 * (e.g. read + write). The tool loop executes them concurrently, so a mutation
 * sibling can start before an asynchronous read refusal sets the in-run guard.
 * Writes must be staged and committed only after a clean run, otherwise the
 * runner's later throw cannot undo the mutation (storage has no backup).
 *
 * Uses a loopback OpenAI-compatible chat-completions server and the real AI
 * SDK + StandaloneLLMRunner, so the same-response tool-call path is exercised.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalStorageBackend } from "../../core/storage/local-backend.js";
import { StorageAdapter } from "../../core/storage/adapter.js";
import { StandaloneLLMRunner } from "./llm-runner.js";

const OVER_LIMIT = "x".repeat(262150) + "-tail"; // 262,155 bytes > 256 KiB
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Fixture {
  baseUrl: string;
  requests: () => number;
  close: () => Promise<void>;
}

/** Serve one assistant message with the given tool_calls, then plain text. */
async function startFixture(toolCalls: Array<{ name: string; arguments: string }>): Promise<Fixture> {
  let requests = 0;
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests++;
      const body = requests === 1
        ? {
            id: "chatcmpl-test",
            object: "chat.completion",
            created: 1,
            model: "test-model",
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: toolCalls.map((call, i) => ({
                  id: `call_${i}`,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                })),
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }
        : {
            id: "chatcmpl-test-2",
            object: "chat.completion",
            created: 2,
            model: "test-model",
            choices: [{
              index: 0,
              message: { role: "assistant", content: "done" },
              finish_reason: "stop",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind a port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests: () => requests,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeRunner(baseUrl: string): StandaloneLLMRunner {
  return new StandaloneLLMRunner({
    config: { baseUrl, apiKey: "test-key", model: "test-model", timeoutMs: 10_000 },
    enableTools: true,
    logger,
  });
}

describe("StandaloneLLMRunner same-response read refusal", () => {
  let dir: string | undefined;
  let fixture: Fixture | undefined;

  afterEach(async () => {
    if (fixture) await fixture.close().catch(() => {});
    fixture = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("keeps the storage-backed file intact when read and write share one assistant turn", async () => {
    dir = mkdtempSync(join(tmpdir(), "runner-refusal-storage-"));
    mkdirSync(join(dir, "scene_blocks"), { recursive: true });
    writeFileSync(join(dir, "scene_blocks", "notes.md"), OVER_LIMIT, "utf-8");
    fixture = await startFixture([
      { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
      { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
    ]);

    const runner = makeRunner(fixture.baseUrl);
    await expect(runner.run({
      prompt: "update the scene",
      taskId: "test-read-write-refusal",
      workspaceDir: dir,
      storage: new StorageAdapter(new LocalStorageBackend({ rootDir: dir })),
      storagePrefix: "scene_blocks/",
    })).rejects.toThrow(/read tool refused/);

    expect(fixture.requests()).toBe(1);
    expect(readFileSync(join(dir, "scene_blocks", "notes.md"), "utf-8")).toBe(OVER_LIMIT);
  });

  it("keeps the storage-backed file intact when read and edit share one assistant turn", async () => {
    dir = mkdtempSync(join(tmpdir(), "runner-refusal-edit-"));
    mkdirSync(join(dir, "scene_blocks"), { recursive: true });
    writeFileSync(join(dir, "scene_blocks", "notes.md"), OVER_LIMIT, "utf-8");
    fixture = await startFixture([
      { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
      {
        name: "edit",
        arguments: JSON.stringify({
          path: "notes.md",
          edits: [{ oldText: "-tail", newText: "-changed" }],
        }),
      },
    ]);

    const runner = makeRunner(fixture.baseUrl);
    await expect(runner.run({
      prompt: "edit the scene",
      taskId: "test-read-edit-refusal",
      workspaceDir: dir,
      storage: new StorageAdapter(new LocalStorageBackend({ rootDir: dir })),
      storagePrefix: "scene_blocks/",
    })).rejects.toThrow(/read tool refused/);

    expect(fixture.requests()).toBe(1);
    expect(readFileSync(join(dir, "scene_blocks", "notes.md"), "utf-8")).toBe(OVER_LIMIT);
  });

  it("keeps the sandboxed local file intact when read and write share one assistant turn", async () => {
    dir = mkdtempSync(join(tmpdir(), "runner-refusal-local-"));
    writeFileSync(join(dir, "notes.md"), OVER_LIMIT, "utf-8");
    fixture = await startFixture([
      { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
      { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
    ]);

    const runner = makeRunner(fixture.baseUrl);
    await expect(runner.run({
      prompt: "update the scene",
      taskId: "test-local-read-write-refusal",
      workspaceDir: dir,
    })).rejects.toThrow(/read tool refused/);

    expect(fixture.requests()).toBe(1);
    expect(readFileSync(join(dir, "notes.md"), "utf-8")).toBe(OVER_LIMIT);
  });
});
