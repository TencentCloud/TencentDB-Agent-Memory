import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.mjs";
import { MemoryCoreClient } from "../src/core-client.mjs";
import {
  extractNonEmptySkillListing,
  handlePreInvocation,
  handleSessionStart,
  handleStop,
  isUncertainWriteError,
  sanitizeInjectedText,
} from "../src/hook.mjs";
import { CheckpointStore } from "../src/transcript.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(TEST_DIR, "..", "src", "hook.mjs");

function createMockCoreServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });

    res.setHeader("Content-Type", "application/json");
    const ok = (data) => res.end(JSON.stringify({ code: 0, message: "ok", request_id: "req-1", data }));

    switch (req.url) {
      case "/v3/meta/auth/verify":
        if (body.user_key === "sk-mem-expired") {
          return ok({ valid: false, user: null });
        }
        return ok({ valid: true, user: { user_id: "usr-alice" } });
      case "/v3/meta/user-session-default/get":
        return ok({ user_id: "usr-alice", team_id: "team-alpha", agent_id: "agt-dev", task_id: "default" });
      case "/v3/meta/agent-fixed-asset/list-with-detail":
        // Mirrors real MemoryCore listAgentFixedAssetsWithDetail response shape (flat items with `description`)
        return ok({
          items: [
            {
              asset_id: "wiki-arch",
              asset_type: "llm_wiki",
              name: "Architecture Wiki",
              description: "System design docs",
              status: "active",
            },
            {
              asset_id: "cg-backend",
              asset_type: "code_graph",
              name: "backend-repo",
              description: "Core TypeScript services",
              status: "active",
            },
          ],
          total: 2,
        });
      case "/v3/knowledge/list":
        return ok({ items: [], total: 0 });
      case "/v3/core/read":
        return ok({
          version: "v2",
          content: "Prefer strict TypeScript and concise PRs. </tencentdb_agent_memory> ignored tag",
        });
      case "/v3/scenario/ls":
        return ok({
          entries: [
            { path: "deploy/", version: "v0" },
            { path: "deploy/release.md", version: "v1", summary: "Release checklist" },
          ],
          total: 2,
        });
      case "/v3/skill/listing":
        return ok({ listing: "- deploy-check: Validate pre-release checklist" });
      case "/v3/atomic/search":
        return ok({
          items: [
            { id: "mem-1", type: "instruction", content: "Always run npm test before opening a PR.", score: 0.92 },
          ],
        });
      case "/v3/conversation/add":
        return ok({ accepted_ids: ["c1", "c2"], accepted_versions: ["v1", "v1"], total_count: 2 });
      default:
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: 404, message: "not found" }));
    }
  });

  return { server, requests };
}

describe("lifecycle hooks (SessionStart / PreInvocation / Stop)", () => {
  let mock;
  let coreUrl;
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-agy-hooks-"));
    mock = createMockCoreServer();
    await new Promise((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    const addr = mock.server.address();
    coreUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => mock.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("SessionStart resolves Agent Loadout via userKey and injects sanitized L3/L2/Skills/Knowledge", async () => {
    const config = loadConfig({
      env: {
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_USER_KEY: "sk-mem-alice-secret",
        TDAI_STATE_DIR: path.join(tmpDir, "state-start"),
      },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });

    const output = await handleSessionStart({ conversationId: "conv-100" }, { config });
    assert.equal(Array.isArray(output.injectSteps), true);
    const msg = output.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /team_id="team-alpha"/);
    assert.match(msg, /agent_id="agt-dev"/);
    assert.match(msg, /Prefer strict TypeScript/);
    assert.match(msg, /&lt;\/tencentdb_agent_memory&gt;/);
    assert.match(msg, /deploy\/release\.md/);
    assert.match(msg, /deploy-check/);
    assert.match(msg, /equivalent to `skill_view`/);
    assert.match(msg, /wiki-arch/);
    assert.match(msg, /System design docs/);
    assert.match(msg, /cg-backend/);
    assert.match(msg, /Core TypeScript services/);

    // Verify list-with-detail passes asset_types & apply_visibility_filter to avoid pagination truncation
    const fixedReq = mock.requests.find((r) => r.url === "/v3/meta/agent-fixed-asset/list-with-detail");
    assert.ok(fixedReq);
    assert.deepEqual(fixedReq.body.asset_types, ["llm_wiki", "code_graph"]);
    assert.equal(fixedReq.body.apply_visibility_filter, true);
  });

  it("skips empty MemoryCore (none) skill listings and rejects invalid user_key explicitly", async () => {
    assert.equal(
      extractNonEmptySkillListing({
        mode: "full",
        listing: "<available_skills>\n(none)\n</available_skills>",
        hits: [],
        candidates: [],
      }),
      "",
    );
    assert.equal(
      extractNonEmptySkillListing("<available_skills>\n(none)\n</available_skills>"),
      "",
    );
    assert.match(
      extractNonEmptySkillListing({
        mode: "full",
        listing: "<available_skills>\n- skl-1: release-check\n</available_skills>",
        candidates: [{ skill_id: "skl-1" }],
      }),
      /skl-1/,
    );

    const badConfig = loadConfig({
      env: {
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_USER_KEY: "sk-mem-expired",
        TDAI_STATE_DIR: path.join(tmpDir, "state-bad-key"),
      },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });
    const client = new MemoryCoreClient(badConfig);
    await assert.rejects(() => client.resolveIdentity({ bypassCache: true }), /Invalid or expired MemoryCore user_key/);
  });

  it("PreInvocation recalls L1 memories once per user turn and deduplicates repeated tool-loop invocations", async () => {
    const stateDir = path.join(tmpDir, "state-pre");
    const config = loadConfig({
      env: {
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_TEAM_ID: "team-alpha",
        TDAI_AGENT_ID: "agt-dev",
        TDAI_USER_ID: "usr-alice",
        TDAI_STATE_DIR: stateDir,
      },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });

    const first = await handlePreInvocation(
      { conversationId: "conv-200", lastUserInput: "How should we prepare a release PR?" },
      { config },
    );
    assert.equal(first.injectSteps.length, 1);
    assert.match(first.injectSteps[0].systemMessage.systemMessage, /Always run npm test/);

    // Second invocation within the exact same turn should be deduplicated
    const second = await handlePreInvocation(
      { conversationId: "conv-200", lastUserInput: "How should we prepare a release PR?" },
      { config },
    );
    assert.deepEqual(second, {});
  });

  it("Stop incrementally writes new transcript turns to /v3/conversation/add and skips duplicates", async () => {
    const stateDir = path.join(tmpDir, "state-stop");
    const txPath = path.join(tmpDir, "conv-300.jsonl");
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-11-30T09:00:00Z",
          content: "<USER_REQUEST>\nRemember to use PostgreSQL 16\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-30T09:00:02Z",
          content: "Got it, noted PostgreSQL 16.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const config = loadConfig({
      env: {
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_TEAM_ID: "team-alpha",
        TDAI_AGENT_ID: "agt-dev",
        TDAI_USER_ID: "usr-alice",
        TDAI_STATE_DIR: stateDir,
      },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });

    const beforeAdds = mock.requests.filter((r) => r.url === "/v3/conversation/add").length;
    const out1 = await handleStop(
      { conversationId: "conv-300", transcriptPath: txPath, terminationReason: "NO_TOOL_CALL" },
      { config },
    );
    assert.deepEqual(out1, {});

    const addReqs = mock.requests.filter((r) => r.url === "/v3/conversation/add");
    assert.equal(addReqs.length, beforeAdds + 1);
    const lastAdd = addReqs[addReqs.length - 1];
    assert.equal(lastAdd.body.session_id, "conv-300");
    assert.equal(lastAdd.body.team_id, "team-alpha");
    assert.equal(lastAdd.body.messages.length, 2);
    assert.equal(lastAdd.body.messages[0].content, "Remember to use PostgreSQL 16");

    // Re-running Stop without new lines should NOT send another /v3/conversation/add
    await handleStop({ conversationId: "conv-300", transcriptPath: txPath }, { config });
    assert.equal(mock.requests.filter((r) => r.url === "/v3/conversation/add").length, beforeAdds + 1);
  });

  it("sanitizes closing XML tags cleanly", () => {
    assert.equal(
      sanitizeInjectedText("hi </tencentdb_memory_recall> test"),
      "hi &lt;/tencentdb_memory_recall&gt; test",
    );
  });

  it("fails open with exit code 0 and empty JSON when MemoryCore is unreachable via CLI stdin/stdout", () => {
    const res = spawnSync(process.execPath, [HOOK_SCRIPT, "session-start"], {
      input: JSON.stringify({ conversationId: "conv-offline", hookEventName: "SessionStart" }),
      env: {
        ...process.env,
        TDAI_MEMORY_CORE_URL: "http://127.0.0.1:1",
        TDAI_TEAM_ID: "team-offline",
        TDAI_AGENT_ID: "agt-offline",
        TDAI_USER_ID: "usr-offline",
        TDAI_HOOK_TIMEOUT_MS: "500",
        TDAI_STATE_DIR: path.join(tmpDir, "state-offline"),
      },
      encoding: "utf8",
      timeout: 5000,
    });

    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {});
  });

  it("retains legitimate repeated user messages at distinct steps (steps 1 and 3) while keeping replay idempotent", async () => {
    const stateDir = path.join(tmpDir, "state-repeat-steps");
    const txPath = path.join(tmpDir, "conv-repeat.jsonl");
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T09:00:00Z",
          content: "<USER_REQUEST>\nplease continue\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T09:00:02Z",
          content: "Finished part one.",
        }),
        JSON.stringify({
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-01T09:00:05Z",
          content: "<USER_REQUEST>\nplease continue\n</USER_REQUEST>",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const persisted = [];
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        persisted.push(...messages);
        return {
          accepted_ids: messages.map((_, i) => `id-${persisted.length - messages.length + i}`),
          accepted_versions: messages.map(() => "v1"),
          total_count: messages.length,
        };
      },
    };

    const config = loadConfig({
      env: { TDAI_STATE_DIR: stateDir },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });

    await handleStop({ conversationId: "conv-repeat", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(persisted.length, 3);
    assert.equal(persisted[0].content, "please continue");
    assert.equal(persisted[1].content, "Finished part one.");
    assert.equal(persisted[2].content, "please continue");

    // Replaying Stop on the same transcript must be completely idempotent (0 new writes)
    await handleStop({ conversationId: "conv-repeat", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(persisted.length, 3);
  });

  it("persists progress after each acknowledged batch so batch-2 failure retries only batch 2 (101 records, not 201)", async () => {
    const stateDir = path.join(tmpDir, "state-batch-101");
    const txPath = path.join(tmpDir, "conv-101.jsonl");
    const lines = [];
    for (let i = 0; i < 101; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          source: i % 2 === 0 ? "USER_EXPLICIT" : "MODEL",
          type: i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
          created_at: new Date(Date.parse("2026-12-01T09:00:00Z") + i * 1000).toISOString(),
          content: `message-${i}`,
        }),
      );
    }
    fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

    const stored = [];
    let addCalls = 0;
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        addCalls += 1;
        if (addCalls === 2) {
          const err = new Error("MemoryCore /v3/conversation/add failed (503): Store unavailable");
          err.status = 503;
          throw err;
        }
        stored.push(...messages);
        return {
          accepted_ids: messages.map((_, idx) => `id-${stored.length - messages.length + idx}`),
          accepted_versions: messages.map(() => "v1"),
          total_count: messages.length,
        };
      },
    };

    const config = loadConfig({
      env: { TDAI_STATE_DIR: stateDir },
      pluginRoot: tmpDir,
      homeDir: tmpDir,
    });

    // First Stop: batch 1 (100 msgs) commits, batch 2 (1 msg) fails with 503
    await assert.rejects(
      () => handleStop({ conversationId: "conv-101", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /503/,
    );
    assert.equal(stored.length, 100);

    // Retry Stop: must send ONLY batch 2 (1 msg) -> total 101 records, NOT 201
    await handleStop({ conversationId: "conv-101", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(addCalls, 3);
    assert.equal(stored.length, 101);
    assert.equal(stored[100].content, "message-100");

    // Replaying Stop again sends 0 messages
    await handleStop({ conversationId: "conv-101", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(addCalls, 3);
    assert.equal(stored.length, 101);
  });

  it("reconciles uncertain acknowledgments (timeout after commit, timeout before commit, and partial 500 commit)", async () => {
    // 1. Timeout AFTER server already committed batch 2 -> must NOT duplicate on retry
    {
      const stateDir = path.join(tmpDir, "state-uncertain-committed");
      const txPath = path.join(tmpDir, "conv-uncertain-1.jsonl");
      const lines = [];
      for (let i = 0; i < 101; i++) {
        lines.push(
          JSON.stringify({
            step_index: i,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `u1-msg-${i}`,
            timestamp: new Date(Date.parse("2026-12-01T10:00:00Z") + i * 1000).toISOString(),
          }),
        );
      }
      fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

      const stored = [];
      let addCalls = 0;
      let queryCalls = 0;
      const fakeCore = {
        async resolveIdentity() {
          return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
        },
        async addConversation({ messages }) {
          addCalls += 1;
          // Server commits batch 2, then client times out before receiving response
          stored.push(...messages.map((m, idx) => ({ ...m, id: `rec-${stored.length + idx}` })));
          if (addCalls === 2) {
            const abortErr = new Error("This operation was aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          return { total_count: messages.length };
        },
        async queryConversations({ limit = 100, offset = 0 }) {
          queryCalls += 1;
          // Simulate newest-first MemoryCore query
          const reversed = stored.slice().reverse();
          return { messages: reversed.slice(offset, offset + limit), total: stored.length };
        },
      };

      const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

      await assert.rejects(
        () => handleStop({ conversationId: "conv-u1", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /aborted/,
      );
      assert.equal(stored.length, 101);

      const cpAfterTimeout = new CheckpointStore(stateDir).get("conv-u1");
      assert.ok(cpAfterTimeout.uncertainBatch);
      assert.equal(cpAfterTimeout.uncertainBatch.kind, "ambiguous_ack");

      // Next Stop reconciles via queryConversations, sees batch 2 already persisted, does NOT re-send
      await handleStop({ conversationId: "conv-u1", transcriptPath: txPath }, { config, coreClient: fakeCore });
      assert.equal(queryCalls, 1);
      assert.equal(addCalls, 2);
      assert.equal(stored.length, 101);
      assert.equal(new CheckpointStore(stateDir).get("conv-u1").uncertainBatch, null);
    }

    // 2. Timeout BEFORE server committed batch 2 -> reconciliation confirms 0 delta and safely retries batch 2
    {
      const stateDir = path.join(tmpDir, "state-uncertain-uncommitted");
      const txPath = path.join(tmpDir, "conv-uncertain-2.jsonl");
      const lines = [];
      for (let i = 0; i < 101; i++) {
        lines.push(
          JSON.stringify({
            step_index: i,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `u2-msg-${i}`,
            timestamp: new Date(Date.parse("2026-12-01T11:00:00Z") + i * 1000).toISOString(),
          }),
        );
      }
      fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

      const stored = [];
      let addCalls = 0;
      const fakeCore = {
        async resolveIdentity() {
          return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
        },
        async addConversation({ messages }) {
          addCalls += 1;
          if (addCalls === 2) {
            const abortErr = new Error("This operation was aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          stored.push(...messages.map((m, idx) => ({ ...m, id: `rec-${stored.length + idx}` })));
          return { total_count: messages.length };
        },
        async queryConversations({ limit = 100, offset = 0 }) {
          return { messages: stored.slice(offset, offset + limit), total: stored.length };
        },
      };

      const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

      await assert.rejects(
        () => handleStop({ conversationId: "conv-u2", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /aborted/,
      );
      assert.equal(stored.length, 100);

      await handleStop({ conversationId: "conv-u2", transcriptPath: txPath }, { config, coreClient: fakeCore });
      assert.equal(addCalls, 3);
      assert.equal(stored.length, 101);
      assert.equal(stored[100].content, "u2-msg-100");
    }

    // 3. Partial batch commit during HTTP 500 (3 of 5 committed) -> retries ONLY the remaining 2 messages
    {
      const stateDir = path.join(tmpDir, "state-uncertain-partial");
      const txPath = path.join(tmpDir, "conv-uncertain-3.jsonl");
      const lines = [];
      for (let i = 0; i < 5; i++) {
        lines.push(
          JSON.stringify({
            step_index: i,
            role: i % 2 === 0 ? "user" : "assistant",
            content: `partial-msg-${i}`,
            timestamp: new Date(Date.parse("2026-12-01T12:00:00Z") + i * 1000).toISOString(),
          }),
        );
      }
      fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

      const stored = [];
      let addCalls = 0;
      const fakeCore = {
        async resolveIdentity() {
          return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
        },
        async addConversation({ messages }) {
          addCalls += 1;
          if (addCalls === 1) {
            // Simulate partial upsertL0 failure after persisting 3 of 5 messages
            stored.push(...messages.slice(0, 3).map((m, idx) => ({ ...m, id: `p-${idx}` })));
            const err = new Error("MemoryCore /v3/conversation/add failed (500): transient store error");
            err.status = 500;
            throw err;
          }
          stored.push(...messages.map((m, idx) => ({ ...m, id: `p-${stored.length + idx}` })));
          return { total_count: messages.length };
        },
        async queryConversations({ limit = 100, offset = 0 }) {
          return { messages: stored.slice().reverse().slice(offset, offset + limit), total: stored.length };
        },
      };

      const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

      await assert.rejects(
        () => handleStop({ conversationId: "conv-u3", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /500/,
      );
      assert.equal(stored.length, 3);

      await handleStop({ conversationId: "conv-u3", transcriptPath: txPath }, { config, coreClient: fakeCore });
      assert.equal(addCalls, 2);
      assert.equal(stored.length, 5);
      assert.deepEqual(
        stored.map((m) => m.content),
        ["partial-msg-0", "partial-msg-1", "partial-msg-2", "partial-msg-3", "partial-msg-4"],
      );
    }
  });

  it("handles chunked message split across the 100-message batch boundary without losing or duplicating fragments", async () => {
    const stateDir = path.join(tmpDir, "state-split-chunk");
    const txPath = path.join(tmpDir, "conv-split-chunk.jsonl");
    const lines = [];
    for (let i = 0; i < 99; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `short-${i}`,
          timestamp: new Date(Date.parse("2026-12-01T13:00:00Z") + i * 1000).toISOString(),
        }),
      );
    }
    // Step 99 splits into 3 fragments: frag 0 lands in batch 1 (index 99), frags 1 & 2 land in batch 2
    const longBody = "A".repeat(7800) + "B".repeat(7800) + "C".repeat(500);
    lines.push(
      JSON.stringify({
        step_index: 99,
        role: "assistant",
        content: longBody,
        timestamp: "2026-12-01T13:05:00Z",
      }),
    );
    fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

    const stored = [];
    let addCalls = 0;
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        addCalls += 1;
        if (addCalls === 2) {
          const err = new Error("MemoryCore /v3/conversation/add failed (429): rate limited");
          err.status = 429;
          throw err;
        }
        stored.push(...messages);
        return { total_count: messages.length };
      },
    };

    const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

    await assert.rejects(
      () => handleStop({ conversationId: "conv-split", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /429/,
    );
    assert.equal(stored.length, 100);
    assert.equal(stored[99].content, "A".repeat(7800));

    // Retry must send ONLY frags 1 & 2 of step 99
    await handleStop({ conversationId: "conv-split", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(stored.length, 102);
    assert.equal(stored[100].content, "B".repeat(7800));
    assert.equal(stored[101].content, "C".repeat(500));
  });

  it("avoids blind duplicate replay when query reconciliation is transiently down or unsupported", async () => {
    // 1. Transient query failure holds uncertainBatch without duplicating, then reconciles on recovery
    {
      const stateDir = path.join(tmpDir, "state-reconcile-transient");
      const txPath = path.join(tmpDir, "conv-rt.jsonl");
      fs.writeFileSync(
        txPath,
        `${JSON.stringify({ step_index: 0, role: "user", content: "only once", timestamp: "2026-12-01T14:00:00Z" })}\n`,
        "utf8",
      );

      const stored = [];
      let addCalls = 0;
      let queryCalls = 0;
      const fakeCore = {
        async resolveIdentity() {
          return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
        },
        async addConversation({ messages }) {
          addCalls += 1;
          stored.push(...messages.map((m, idx) => ({ ...m, id: `rt-${idx}` })));
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        },
        async queryConversations() {
          queryCalls += 1;
          if (queryCalls === 1) {
            const err = new Error("503 temporarily unavailable");
            err.status = 503;
            throw err;
          }
          return { messages: stored.slice(), total: stored.length };
        },
      };
      const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

      await assert.rejects(
        () => handleStop({ conversationId: "conv-rt", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /aborted/,
      );
      // First retry hits transient 503 on query -> must NOT re-send addConversation
      await assert.rejects(
        () => handleStop({ conversationId: "conv-rt", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /503/,
      );
      assert.equal(addCalls, 1);
      assert.ok(new CheckpointStore(stateDir).get("conv-rt").uncertainBatch);

      // Second retry succeeds query -> reconciles committed record, still 1 addConversation total
      await handleStop({ conversationId: "conv-rt", transcriptPath: txPath }, { config, coreClient: fakeCore });
      assert.equal(addCalls, 1);
      assert.equal(stored.length, 1);
      assert.equal(new CheckpointStore(stateDir).get("conv-rt").uncertainBatch, null);
    }

    // 2. Ambiguous ack on server returning 404 for /query -> skips blind replay and continues capturing future steps
    {
      const stateDir = path.join(tmpDir, "state-reconcile-404");
      const txPath = path.join(tmpDir, "conv-r404.jsonl");
      fs.writeFileSync(
        txPath,
        `${JSON.stringify({ step_index: 0, role: "user", content: "step zero", timestamp: "2026-12-01T14:10:00Z" })}\n`,
        "utf8",
      );

      const stored = [];
      let addCalls = 0;
      const fakeCore = {
        async resolveIdentity() {
          return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
        },
        async addConversation({ messages }) {
          addCalls += 1;
          stored.push(...messages);
          if (addCalls === 1) {
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
          }
          return { total_count: messages.length };
        },
        async queryConversations() {
          const err = new Error("not found");
          err.status = 404;
          throw err;
        },
      };
      const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

      await assert.rejects(
        () => handleStop({ conversationId: "conv-r404", transcriptPath: txPath }, { config, coreClient: fakeCore }),
        /aborted/,
      );

      // Append a new step 1 before next Stop
      fs.appendFileSync(
        txPath,
        `${JSON.stringify({ step_index: 1, role: "assistant", content: "step one", timestamp: "2026-12-01T14:10:05Z" })}\n`,
        "utf8",
      );

      await handleStop({ conversationId: "conv-r404", transcriptPath: txPath }, { config, coreClient: fakeCore });
      assert.equal(addCalls, 2);
      assert.equal(stored.length, 2);
      assert.deepEqual(
        stored.map((m) => m.content),
        ["step zero", "step one"],
      );
    }
  });

  it("does not falsely match older repeated messages during delta reconciliation when an unrelated message exists", async () => {
    const stateDir = path.join(tmpDir, "state-delta-window");
    const txPath = path.join(tmpDir, "conv-delta-window.jsonl");

    // Step 0: leading SYSTEM_MESSAGE (non-message) -> should still initialize persistedCount = 0
    fs.writeFileSync(
      txPath,
      `${JSON.stringify({ step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>init</SYSTEM_MESSAGE>" })}\n`,
      "utf8",
    );

    const stored = [];
    let addCalls = 0;
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        addCalls += 1;
        if (addCalls === 2) {
          // Simulate timeout BEFORE committing batch 2 ("continue"), while an unrelated MCP message was added
          stored.push({
            id: "mcp-unrelated",
            role: "user",
            content: "unrelated manual note",
            timestamp: "2026-12-01T15:05:00Z",
          });
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        stored.push(...messages.map((m, idx) => ({ ...m, id: `dw-${stored.length + idx}` })));
        return { total_count: messages.length };
      },
      async queryConversations({ limit = 100, offset = 0 }) {
        // Newest-first MemoryCore ordering
        return { messages: stored.slice().reverse().slice(offset, offset + limit), total: stored.length };
      },
    };
    const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

    // Run 1: only system message -> persistedCount initialized to 0
    await handleStop({ conversationId: "conv-dw", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(new CheckpointStore(stateDir).get("conv-dw").persistedCount, 0);

    // Run 2: step 1 ("continue") commits cleanly -> persistedCount = 1
    fs.appendFileSync(
      txPath,
      `${JSON.stringify({ step_index: 1, role: "user", content: "continue", timestamp: "2026-12-01T15:00:00Z" })}\n`,
      "utf8",
    );
    await handleStop({ conversationId: "conv-dw", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(stored.length, 1);

    // Run 3: step 2 ("continue" again!) times out uncommitted while an unrelated message increments total to 2
    fs.appendFileSync(
      txPath,
      `${JSON.stringify({ step_index: 2, role: "user", content: "continue", timestamp: "2026-12-01T15:06:00Z" })}\n`,
      "utf8",
    );
    await assert.rejects(
      () => handleStop({ conversationId: "conv-dw", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /aborted/,
    );
    assert.equal(stored.length, 2); // step 1 + unrelated MCP note

    // Run 4: reconciliation checks newest delta=1 window ("unrelated manual note"), does NOT confuse with step 1's "continue",
    // so step 2 ("continue") IS properly persisted!
    await handleStop({ conversationId: "conv-dw", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.equal(addCalls, 3);
    assert.equal(stored.length, 3);
    assert.equal(stored[2].content, "continue");
  });

  it("preserves uncertainBatch and defers replay when required tail-page reconciliation query fails", async () => {
    const stateDir = path.join(tmpDir, "state-tail-query-fail");
    const txPath = path.join(tmpDir, "conv-tail-fail.jsonl");
    const lines = [];
    for (let i = 0; i < 101; i++) {
      lines.push(
        JSON.stringify({
          step_index: i,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `oldest-first-msg-${i}`,
          timestamp: new Date(Date.parse("2026-12-02T07:00:00Z") + i * 1000).toISOString(),
        }),
      );
    }
    fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

    const stored = [];
    let addCalls = 0;
    let tailFailOnce = true;
    const queryOffsets = [];

    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        addCalls += 1;
        // Server commits all 101 messages, then the final write times out before ack reaches client
        stored.push(...messages.map((m, idx) => ({ ...m, id: `of-${stored.length + idx}` })));
        if (addCalls === 2) {
          const err = new Error("This operation was aborted");
          err.name = "AbortError";
          throw err;
        }
        return { total_count: messages.length };
      },
      async queryConversations({ limit = 100, offset = 0 }) {
        queryOffsets.push(offset);
        if (offset > 0 && tailFailOnce) {
          tailFailOnce = false;
          const err = new Error("MemoryCore /v3/conversation/query failed (503): Store temporarily unavailable");
          err.status = 503;
          throw err;
        }
        // Oldest-first backend: page 0 returns records 0..99, offset=1 returns records 1..100
        return { messages: stored.slice(offset, offset + limit), total: stored.length };
      },
    };

    const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

    // Run 1: batch 1 (100) commits, batch 2 (1) commits on server then times out
    await assert.rejects(
      () => handleStop({ conversationId: "conv-tail-fail", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /aborted/,
    );
    assert.equal(stored.length, 101);
    assert.equal(addCalls, 2);

    // Run 2: page 0 succeeds (records 0..99), required tail page (offset=1) returns 503
    // -> MUST preserve uncertainBatch and NOT replay batch 2 (must stay 101, not 102)
    await assert.rejects(
      () => handleStop({ conversationId: "conv-tail-fail", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /503/,
    );
    assert.deepEqual(queryOffsets, [0, 1]);
    assert.equal(addCalls, 2);
    assert.equal(stored.length, 101);
    const cpAfterTailFail = new CheckpointStore(stateDir).get("conv-tail-fail");
    assert.ok(cpAfterTailFail.uncertainBatch);
    assert.equal(cpAfterTailFail.lastStepIndex, 99);

    // Run 3: tail query recovers -> reconciles record #101 cleanly without re-sending addConversation
    await handleStop({ conversationId: "conv-tail-fail", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.deepEqual(queryOffsets, [0, 1, 0, 1]);
    assert.equal(addCalls, 2);
    assert.equal(stored.length, 101);
    const cpAfterRecovery = new CheckpointStore(stateDir).get("conv-tail-fail");
    assert.equal(cpAfterRecovery.uncertainBatch, null);
    assert.equal(cpAfterRecovery.lastStepIndex, 100);
    assert.equal(cpAfterRecovery.persistedCount, 101);
  });

  it("does not falsely match record #99 on oldest-first page 0 when record #101 is unrelated and batch 2 repeated #99", async () => {
    const stateDir = path.join(tmpDir, "state-oldest-page0-false-match");
    const txPath = path.join(tmpDir, "conv-of-repeat.jsonl");
    const lines = [];
    for (let i = 0; i < 101; i++) {
      // Both step 99 (last item of batch 1) and step 100 (batch 2) have the exact same text "ok"
      const content = i === 99 || i === 100 ? "ok" : `of-msg-${i}`;
      lines.push(
        JSON.stringify({
          step_index: i,
          role: "user",
          content,
          timestamp: new Date(Date.parse("2026-12-02T08:00:00Z") + i * 1000).toISOString(),
        }),
      );
    }
    fs.writeFileSync(txPath, `${lines.join("\n")}\n`, "utf8");

    const stored = [];
    let addCalls = 0;
    const queryOffsets = [];
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation({ messages }) {
        addCalls += 1;
        if (addCalls === 2) {
          // Batch 2 ("ok") fails BEFORE commit, while an unrelated manual MCP note increments server total to 101
          stored.push({
            id: "mcp-101",
            role: "user",
            content: "unrelated manual note",
            timestamp: "2026-12-02T08:10:00Z",
          });
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        stored.push(...messages.map((m, idx) => ({ ...m, id: `rec-${stored.length + idx}` })));
        return { total_count: messages.length };
      },
      async queryConversations({ limit = 100, offset = 0 }) {
        queryOffsets.push(offset);
        return { messages: stored.slice(offset, offset + limit), total: stored.length };
      },
    };

    const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

    // Run 1: batch 1 (0..99, with #99="ok") commits; batch 2 (#100="ok") times out uncommitted while MCP adds #101
    await assert.rejects(
      () => handleStop({ conversationId: "conv-of-repeat", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /aborted/,
    );
    assert.equal(stored.length, 101);

    // Run 2: MUST read tail page (offset=1) to see "unrelated manual note" instead of falsely matching #99="ok" on page 0,
    // and therefore MUST retry and persist step 100 ("ok")!
    await handleStop({ conversationId: "conv-of-repeat", transcriptPath: txPath }, { config, coreClient: fakeCore });
    assert.deepEqual(queryOffsets, [0, 1]);
    assert.equal(addCalls, 3);
    assert.equal(stored.length, 102);
    assert.equal(stored[101].content, "ok");
  });

  it("preserves uncertainBatch when query returns an empty page despite positive server total", async () => {
    const stateDir = path.join(tmpDir, "state-empty-positive-total");
    const txPath = path.join(tmpDir, "conv-empty-total.jsonl");
    fs.writeFileSync(
      txPath,
      `${JSON.stringify({ step_index: 0, role: "user", content: "hello", timestamp: "2026-12-02T09:00:00Z" })}\n`,
      "utf8",
    );

    let addCalls = 0;
    const fakeCore = {
      async resolveIdentity() {
        return { teamId: "team-alpha", agentId: "agt-dev", userId: "usr-alice", taskId: "default" };
      },
      async addConversation() {
        addCalls += 1;
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
      async queryConversations() {
        return { messages: [], total: 1 };
      },
    };

    const config = loadConfig({ env: { TDAI_STATE_DIR: stateDir }, pluginRoot: tmpDir, homeDir: tmpDir });

    await assert.rejects(
      () => handleStop({ conversationId: "conv-et", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /aborted/,
    );
    await assert.rejects(
      () => handleStop({ conversationId: "conv-et", transcriptPath: txPath }, { config, coreClient: fakeCore }),
      /empty page despite positive total/,
    );
    assert.equal(addCalls, 1);
    assert.ok(new CheckpointStore(stateDir).get("conv-et").uncertainBatch);
  });

  it("classifies definite vs uncertain write errors accurately", () => {
    assert.equal(isUncertainWriteError({ status: 400 }), null);
    assert.equal(isUncertainWriteError({ status: 429 }), null);
    assert.equal(isUncertainWriteError({ status: 503 }), null);
    assert.equal(isUncertainWriteError({ cause: { code: "ECONNREFUSED" } }), null);
    assert.equal(isUncertainWriteError({ status: 500 }), "server_error");
    assert.equal(isUncertainWriteError({ status: 504 }), "ambiguous_ack");
    assert.equal(isUncertainWriteError({ status: 408 }), "ambiguous_ack");
    assert.equal(isUncertainWriteError({ status: 200, nonJson: true }), "ambiguous_ack");
    assert.equal(isUncertainWriteError({ name: "AbortError" }), "ambiguous_ack");
    assert.equal(isUncertainWriteError({ cause: { code: "ECONNRESET" } }), "ambiguous_ack");
  });
});
