/**
 * Regression for #1997: a single assistant turn can contain several tool calls
 * (e.g. read + write). The tool loop executes them concurrently, so a mutation
 * sibling can start before an asynchronous read refusal sets the in-run guard.
 * Writes must be staged and committed only after a clean run, and mutations
 * staged in the current step must not be visible to sibling reads in the same
 * step — otherwise `write(notes.md)` before `read(notes.md)` would hide the
 * oversized original from the limiter and destroy it on commit.
 *
 * Uses a loopback OpenAI-compatible chat-completions server and the real AI
 * SDK + StandaloneLLMRunner, so the same-response tool-call path (streaming and
 * non-streaming) is exercised.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalStorageBackend } from "../../core/storage/local-backend.js";
import { StorageAdapter } from "../../core/storage/adapter.js";
import { StandaloneLLMRunner, createSandboxedTools } from "./llm-runner.js";
import { WriteStaging } from "./write-staging.js";

const OVER_LIMIT = "x".repeat(262150) + "-tail"; // 262,155 bytes > 256 KiB
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Fixture {
  baseUrl: string;
  requests: () => number;
  close: () => Promise<void>;
}

interface ToolCallSpec {
  name: string;
  arguments: string;
}

/** Serve one assistant message with the given tool_calls, then plain text. */
async function startFixture(
  toolCalls: ToolCallSpec[],
  opts: { stream?: boolean } = {},
): Promise<Fixture> {
  let requests = 0;
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests++;
      const first = requests === 1;
      if (opts.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        if (first) {
          for (const [index, call] of toolCalls.entries()) {
            const chunk = {
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              created: 1,
              model: "test-model",
              choices: [{
                index: 0,
                delta: {
                  ...(index === 0 ? { role: "assistant", content: null } : {}),
                  tool_calls: [{
                    index,
                    id: `call_${index}`,
                    type: "function",
                    function: call,
                  }],
                },
                finish_reason: null,
              }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-test",
            object: "chat.completion.chunk",
            created: 1,
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-test-2",
            object: "chat.completion.chunk",
            created: 2,
            model: "test-model",
            choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
          })}\n\n`);
          res.write(`data: ${JSON.stringify({
            id: "chatcmpl-test-2",
            object: "chat.completion.chunk",
            created: 2,
            model: "test-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          })}\n\n`);
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const body = first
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
                  function: call,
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
      writeJson(res, body);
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

function writeJson(res: ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function makeRunner(baseUrl: string, stream: boolean): StandaloneLLMRunner {
  return new StandaloneLLMRunner({
    config: { baseUrl, apiKey: "test-key", model: "test-model", timeoutMs: 10_000, stream },
    enableTools: true,
    logger,
  });
}

/** Write `OVER_LIMIT` at `path`, run a same-response tool call pair, assert intact. */
async function runRefusalCase(opts: {
  label: string;
  toolCalls: ToolCallSpec[];
  stream: boolean;
  storage: boolean;
}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `runner-refusal-${opts.label}-`));
  let fixture: Fixture | undefined;
  try {
    const fileDir = opts.storage ? join(dir, "scene_blocks") : dir;
    mkdirSync(fileDir, { recursive: true });
    const filePath = join(fileDir, "notes.md");
    writeFileSync(filePath, OVER_LIMIT, "utf-8");
    fixture = await startFixture(opts.toolCalls, { stream: opts.stream });

    const runner = makeRunner(fixture.baseUrl, opts.stream);
    await expect(runner.run({
      prompt: "update the scene",
      taskId: `test-${opts.label}`,
      workspaceDir: dir,
      ...(opts.storage
        ? {
            storage: new StorageAdapter(new LocalStorageBackend({ rootDir: dir })),
            storagePrefix: "scene_blocks/",
          }
        : {}),
    })).rejects.toThrow(/read tool refused/);

    expect(fixture.requests()).toBe(1);
    expect(readFileSync(filePath, "utf-8")).toBe(OVER_LIMIT);
  } finally {
    if (fixture) await fixture.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("StandaloneLLMRunner same-response mutations", () => {
  for (const stream of [false, true]) {
    it.each(["storage", "sandbox"])(
      `composes edit → edit and write → edit on %s (stream=${stream})`,
      async (backend) => {
        const dir = mkdtempSync(join(tmpdir(), "runner-mutations-"));
        let fixture: Fixture | undefined;
        try {
          const storage = backend === "storage"
            ? new StorageAdapter(new LocalStorageBackend({ rootDir: dir }))
            : undefined;
          writeFileSync(join(dir, "existing.md"), "left right", "utf-8");
          const edit = (path: string, oldText: string, newText: string) => ({
            name: "edit",
            arguments: JSON.stringify({ path, edits: [{ oldText, newText }] }),
          });
          fixture = await startFixture([
            edit("existing.md", "left", "first"),
            edit("existing.md", "right", "second"),
            { name: "write", arguments: JSON.stringify({ path: "new.md", content: "draft" }) },
            edit("new.md", "draft", "final"),
          ], { stream });

          await makeRunner(fixture.baseUrl, stream).run({
            prompt: "update both files",
            taskId: "test-same-step-mutations",
            workspaceDir: dir,
            storage,
          });
          expect(readFileSync(join(dir, "existing.md"), "utf-8")).toBe("first second");
          expect(readFileSync(join(dir, "new.md"), "utf-8")).toBe("final");
        } finally {
          if (fixture) await fixture.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }
});

describe("StandaloneLLMRunner same-response read refusal", () => {
  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "non-stream";

    it(`keeps storage file intact for read then write (${mode})`, async () => {
      await runRefusalCase({
        label: `storage-read-write-${mode}`,
        stream,
        storage: true,
        toolCalls: [
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
          { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
        ],
      });
    });

    it(`keeps storage file intact for write then read (${mode})`, async () => {
      await runRefusalCase({
        label: `storage-write-read-${mode}`,
        stream,
        storage: true,
        toolCalls: [
          { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
        ],
      });
    });

    it(`keeps storage file intact for read then edit (${mode})`, async () => {
      await runRefusalCase({
        label: `storage-read-edit-${mode}`,
        stream,
        storage: true,
        toolCalls: [
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
          {
            name: "edit",
            arguments: JSON.stringify({
              path: "notes.md",
              edits: [{ oldText: "-tail", newText: "-changed" }],
            }),
          },
        ],
      });
    });

    it(`keeps storage file intact for edit then read (${mode})`, async () => {
      await runRefusalCase({
        label: `storage-edit-read-${mode}`,
        stream,
        storage: true,
        toolCalls: [
          {
            name: "edit",
            arguments: JSON.stringify({
              path: "notes.md",
              edits: [{ oldText: "-tail", newText: "-changed" }],
            }),
          },
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
        ],
      });
    });

    it(`keeps local workspace file intact for read then write (${mode})`, async () => {
      await runRefusalCase({
        label: `local-read-write-${mode}`,
        stream,
        storage: false,
        toolCalls: [
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
          { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
        ],
      });
    });

    it(`keeps local workspace file intact for write then read (${mode})`, async () => {
      await runRefusalCase({
        label: `local-write-read-${mode}`,
        stream,
        storage: false,
        toolCalls: [
          { name: "write", arguments: JSON.stringify({ path: "notes.md", content: "updated" }) },
          { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
        ],
      });
    });
  }

  it("shows a write staged in an earlier step to a read in the next step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-staged-later-step-"));
    let requests = 0;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        requests++;
        if (requests === 1) {
          writeJson(res, {
            id: "chatcmpl-1",
            object: "chat.completion",
            created: 1,
            model: "test-model",
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_write",
                  type: "function",
                  function: {
                    name: "write",
                    arguments: JSON.stringify({ path: "notes.md", content: "staged-hello" }),
                  },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        } else if (requests === 2) {
          writeJson(res, {
            id: "chatcmpl-2",
            object: "chat.completion",
            created: 2,
            model: "test-model",
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_read",
                  type: "function",
                  function: { name: "read", arguments: JSON.stringify({ path: "notes.md" }) },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        } else {
          // The read tool result must carry the write staged in the previous step.
          writeJson(res, {
            id: "chatcmpl-3",
            object: "chat.completion",
            created: 3,
            model: "test-model",
            choices: [{
              index: 0,
              message: { role: "assistant", content: raw.includes("staged-hello") ? "saw-staged" : "missed" },
              finish_reason: "stop",
            }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          });
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind a port");

    try {
      const runner = makeRunner(`http://127.0.0.1:${address.port}/v1`, false);
      const text = await runner.run({
        prompt: "write then read",
        taskId: "test-later-step-staged-read",
        workspaceDir: dir,
      });
      expect(text).toBe("saw-staged");
      expect(requests).toBe(3);
      expect(readFileSync(join(dir, "notes.md"), "utf-8")).toBe("staged-hello");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("sandboxed tools: non-ENOENT readFile failure is not treated as a missing file", () => {
  it("fires io-error instead of staging a null-original rollback that would delete the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-read-error-"));
    try {
      mkdirSync(join(dir, "adir")); // readFile(directory) throws EISDIR on this platform
      const events: Array<[string, number]> = [];
      const tools = createSandboxedTools(dir, undefined, {
        staging: new WriteStaging(),
        onReadRefused: (kind, totalBytes) => events.push([kind, totalBytes]),
      }) as any;

      const res = await tools.write.execute({ path: "adir", content: "x" });
      expect(JSON.parse(res).error).toBeTruthy();
      expect(events).toEqual([["io-error", 0]]);
      expect(existsSync(join(dir, "adir"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
