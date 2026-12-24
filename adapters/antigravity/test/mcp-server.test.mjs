import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.mjs";
import { MCP_TOOLS, createMcpDispatcher } from "../src/mcp-server.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_SCRIPT = path.resolve(TEST_DIR, "..", "src", "mcp-server.mjs");

function startMockServers() {
  const coreServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.setHeader("Content-Type", "application/json");
    const ok = (data) => res.end(JSON.stringify({ code: 0, message: "ok", data }));

    switch (req.url) {
      case "/health":
        return res.end(JSON.stringify({ status: "ok" }));
      case "/v3/atomic/search":
        return ok({ items: [{ id: "mem-42", content: `Match for ${body.query}`, score: 0.88 }] });
      case "/v3/conversation/search":
        return ok({ messages: [{ id: "msg-1", role: "user", content: "Deploy at 10am", score: 0.77 }] });
      case "/v3/conversation/add":
        return ok({ accepted_ids: ["msg-99"], accepted_versions: ["v1"], total_count: body.messages.length });
      case "/v3/scenario/ls":
        return ok({ entries: [{ path: "ops/runbook.md", version: "v1" }], total: 1 });
      case "/v3/scenario/read":
        return ok({ path: body.path, version: "v1", content: "# Runbook\nRestart pods safely." });
      case "/v3/core/read":
        if (body.version === "empty") {
          return ok({ version: null, content: null });
        }
        return ok({ version: "v3", content: "Core persona profile." });
      case "/v3/skill/search":
        return ok({ items: [{ skill_id: "skl-1", name: "db-migration", description: "Safe SQL migration" }] });
      case "/v3/skill/get":
        return ok({ skill_id: body.skill_id, name: "db-migration", content: "# DB Migration Skill" });
      case "/v3/knowledge/list":
        return ok({
          items: [
            { knowledge_id: "wiki-1", type: "wiki", name: "Engineering Wiki", summary: "Design docs" },
            { knowledge_id: "cg-1", type: "code-graph", name: "core-repo", summary: "TS codebase" },
          ],
          total: 2,
        });
      default:
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: 404, message: "not found" }));
    }
  });

  const knowledgeServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    res.setHeader("Content-Type", "application/json");
    const ok = (data) => res.end(JSON.stringify({ code: 0, message: "ok", data }));

    switch (req.url) {
      case "/health":
        return res.end(JSON.stringify({ status: "ok" }));
      case "/v3/tools/list":
        return ok({
          knowledge_id: body.knowledge_id,
          type: body.knowledge_id.startsWith("wiki-") ? "wiki" : "code-graph",
          name: "core-repo",
          status: "ready",
          tools: [
            { name: "explore", description: "Explore symbol source code", params: { query: { type: "string", required: true } } },
            { name: "callers", description: "List symbol callers", params: { symbol: { type: "string", required: true } } },
          ],
        });
      case "/v3/tools/call":
        return ok({
          text: `Executed ${body.tool_name} on ${body.knowledge_id} with ${JSON.stringify(body.params)}`,
          isError: false,
        });
      default:
        res.statusCode = 404;
        return res.end(JSON.stringify({ code: 404, message: "not found" }));
    }
  });

  return { coreServer, knowledgeServer };
}

describe("MCP server (JSON-RPC 2.0 + MemoryCore & MemoryKnowledge bridge)", () => {
  let coreServer;
  let knowledgeServer;
  let coreUrl;
  let knowledgeUrl;

  before(async () => {
    ({ coreServer, knowledgeServer } = startMockServers());
    await new Promise((resolve) => coreServer.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => knowledgeServer.listen(0, "127.0.0.1", resolve));
    coreUrl = `http://127.0.0.1:${coreServer.address().port}`;
    knowledgeUrl = `http://127.0.0.1:${knowledgeServer.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => coreServer.close(resolve));
    await new Promise((resolve) => knowledgeServer.close(resolve));
  });

  it("handles initialize, tools/list, and tools/call across L0-L3, Skills, Wiki, and CodeGraph", async () => {
    const config = loadConfig({
      env: {
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_KNOWLEDGE_URL: knowledgeUrl,
        TDAI_TEAM_ID: "team-1",
        TDAI_AGENT_ID: "agt-1",
        TDAI_USER_ID: "usr-1",
      },
    });
    const { handleMessage } = createMcpDispatcher({ config });

    const init = await handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    assert.equal(init.result.serverInfo.name, "tencentdb-agent-memory");

    const listed = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(listed.result.tools.length, MCP_TOOLS.length);

    // L1 search
    const searchRes = await handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "database" } },
    });
    assert.equal(searchRes.result.isError, false);
    assert.match(searchRes.result.content[0].text, /Match for database/);

    // Skills
    const skillRes = await handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "skill_get", arguments: { skill_id: "skl-1" } },
    });
    assert.match(skillRes.result.content[0].text, /# DB Migration Skill/);

    // Knowledge list + tools/list + tools/call (CodeGraph)
    const kList = await handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "knowledge_list", arguments: {} },
    });
    assert.match(kList.result.content[0].text, /cg-1/);
    assert.match(kList.result.content[0].text, /wiki-1/);

    const kTools = await handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "knowledge_tools_list", arguments: { knowledge_id: "cg-1" } },
    });
    assert.match(kTools.result.content[0].text, /"name": "callers"/);

    const kCall = await handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "knowledge_tool_call",
        arguments: { knowledge_id: "cg-1", tool_name: "impact", params: { symbol: "AuthService", depth: 2 } },
      },
    });
    assert.equal(kCall.result.isError, false);
    assert.match(kCall.result.content[0].text, /Executed impact on cg-1/);

    // Status health check
    const status = await handleMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "memory_status", arguments: {} },
    });
    const parsedStatus = JSON.parse(status.result.content[0].text);
    assert.equal(parsedStatus.memoryCoreHealth.ok, true);
    assert.equal(parsedStatus.memoryKnowledgeHealth.ok, true);

    // Null L3 core profile returns friendly fallback message
    const emptyCore = await handleMessage({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "memory_core_read", arguments: { version: "empty" } },
    });
    assert.equal(emptyCore.result.isError, false);
    assert.match(emptyCore.result.content[0].text, /No L3 core memory found yet/);

    // Invalid / missing required arguments return clean isError responses instead of TypeError
    const badSearch = await handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "memory_search", arguments: {} },
    });
    assert.equal(badSearch.result.isError, true);
    assert.match(badSearch.result.content[0].text, /'query' must be a non-empty string/);

    const badSkill = await handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "skill_get", arguments: {} },
    });
    assert.equal(badSkill.result.isError, true);
    assert.match(badSkill.result.content[0].text, /either 'skill_id' or 'skill_name' is required/);
  });

  it("communicates end-to-end over stdio NDJSON as a real spawned Node subprocess", async () => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
      env: {
        ...process.env,
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_KNOWLEDGE_URL: knowledgeUrl,
        TDAI_TEAM_ID: "team-1",
        TDAI_AGENT_ID: "agt-1",
        TDAI_USER_ID: "usr-1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    const done = new Promise((resolve, reject) => {
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          responses.push(JSON.parse(line));
          if (responses.length >= 2) resolve();
        }
      });
      child.on("error", reject);
      setTimeout(() => reject(new Error("MCP stdio test timed out")), 8000);
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);

    await done;
    child.kill();

    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, "tencentdb-agent-memory");
    assert.equal(responses[1].id, 2);
    assert.equal(responses[1].result.tools.length, MCP_TOOLS.length);
  });

  it("supports Content-Length framed stdio requests as well as NDJSON", async () => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
      env: {
        ...process.env,
        TDAI_MEMORY_CORE_URL: coreUrl,
        TDAI_KNOWLEDGE_URL: knowledgeUrl,
        TDAI_TEAM_ID: "team-1",
        TDAI_AGENT_ID: "agt-1",
        TDAI_USER_ID: "usr-1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const reply = await new Promise((resolve, reject) => {
      let raw = Buffer.alloc(0);
      child.stdout.on("data", (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        const sep = raw.indexOf("\r\n\r\n");
        if (sep !== -1) {
          const header = raw.subarray(0, sep).toString("utf8");
          const match = /Content-Length:\s*(\d+)/i.exec(header);
          if (match) {
            const len = Number.parseInt(match[1], 10);
            if (raw.length >= sep + 4 + len) {
              resolve(JSON.parse(raw.subarray(sep + 4, sep + 4 + len).toString("utf8")));
            }
          }
        }
      });
      child.on("error", reject);
      setTimeout(() => reject(new Error("Content-Length stdio test timed out")), 8000);

      const reqPayload = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(reqPayload, "utf8")}\r\n\r\n${reqPayload}`);
    });

    child.kill();
    assert.equal(reply.id, 9);
    assert.deepEqual(reply.result, {});
  });
});
