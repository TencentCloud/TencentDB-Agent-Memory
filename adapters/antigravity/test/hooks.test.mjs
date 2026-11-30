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
  sanitizeInjectedText,
} from "../src/hook.mjs";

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
});
