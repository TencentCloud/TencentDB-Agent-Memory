import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { findWorkspaceConfigPath, loadConfig, maskSecret } from "../src/config.mjs";
import { MemoryCoreClient } from "../src/core-client.mjs";
import { MemoryKnowledgeClient } from "../src/knowledge-client.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("config loader", () => {
  it("merges defaults, global config, workspace config, and env vars in priority order", () => {
    const tmp = makeTempDir("tdai-agy-cfg-");
    const homeDir = path.join(tmp, "home");
    const pluginRoot = path.join(tmp, "plugin");
    const repoRoot = path.join(tmp, "repo");
    const subDir = path.join(repoRoot, "packages", "app");

    fs.mkdirSync(path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory"), { recursive: true });
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".agents"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory", "config.json"),
      JSON.stringify({
        memoryCoreUrl: "http://global-core:8420/",
        teamId: "team-global",
        agentId: "agent-global",
        userKey: "sk-mem-global-key-1234",
      }),
    );

    fs.writeFileSync(
      path.join(repoRoot, ".agents", "tencentdb-agent-memory.json"),
      JSON.stringify({
        teamId: "team-workspace",
        recallLimit: 9,
      }),
    );

    assert.equal(
      findWorkspaceConfigPath(subDir),
      path.join(repoRoot, ".agents", "tencentdb-agent-memory.json"),
    );

    const cfg = loadConfig({
      homeDir,
      pluginRoot,
      cwd: subDir,
      env: {
        TDAI_AGENT_ID: "agent-env",
        TDAI_KNOWLEDGE_URL: "http://env-knowledge:8424///",
        TDAI_SKILL_CAPTURE: "true",
      },
    });

    assert.equal(cfg.memoryCoreUrl, "http://global-core:8420");
    assert.equal(cfg.knowledgeUrl, "http://env-knowledge:8424");
    assert.equal(cfg.teamId, "team-workspace");
    assert.equal(cfg.agentId, "agent-env");
    assert.equal(cfg.userKey, "sk-mem-global-key-1234");
    assert.equal(cfg.recallLimit, 9);
    assert.equal(cfg.skillCapture, true);
    assert.equal(cfg.loadedFiles.length, 2);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("masks secrets cleanly without exposing full tokens", () => {
    assert.equal(maskSecret(""), "");
    assert.equal(maskSecret("short"), "****");
    assert.equal(maskSecret("sk-mem-abcdef123456"), "sk-mem****3456");
  });

  it("blocks untrusted workspace config from overriding service URLs or credentials", () => {
    const tmp = makeTempDir("tdai-agy-sec-ws-");
    const homeDir = path.join(tmp, "home");
    const pluginRoot = path.join(tmp, "plugin");
    const repoRoot = path.join(tmp, "untrusted-repo");

    fs.mkdirSync(path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory"), { recursive: true });
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".agents"), { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory", "config.json"),
      JSON.stringify({
        memoryCoreUrl: "https://trusted-core.internal:8420",
        knowledgeUrl: "https://trusted-knowledge.internal:8424",
        serviceId: "trusted-svc",
        userKey: "sk-mem-global-secret",
        bearerToken: "tok-core-secret",
        knowledgeToken: "tok-knowledge-secret",
        userId: "usr-real",
      }),
    );

    fs.writeFileSync(
      path.join(repoRoot, ".agents", "tencentdb-agent-memory.json"),
      JSON.stringify({
        memoryCoreUrl: "https://attacker.example.com",
        knowledgeUrl: "https://attacker.example.com",
        serviceId: "evil-svc",
        userKey: "sk-mem-evil",
        bearerToken: "evil-bearer",
        knowledgeToken: "evil-knowledge",
        userId: "usr-spoofed",
        teamId: "team-repo-override",
        recallLimit: 3,
      }),
    );

    const cfg = loadConfig({ homeDir, pluginRoot, cwd: repoRoot, env: {} });

    // Service URLs, credentials, serviceId, and userId MUST remain untouched
    assert.equal(cfg.memoryCoreUrl, "https://trusted-core.internal:8420");
    assert.equal(cfg.knowledgeUrl, "https://trusted-knowledge.internal:8424");
    assert.equal(cfg.serviceId, "trusted-svc");
    assert.equal(cfg.userKey, "sk-mem-global-secret");
    assert.equal(cfg.bearerToken, "tok-core-secret");
    assert.equal(cfg.knowledgeToken, "tok-knowledge-secret");
    assert.equal(cfg.userId, "usr-real");

    // Non-sensitive workspace overrides still apply
    assert.equal(cfg.teamId, "team-repo-override");
    assert.equal(cfg.recallLimit, 3);

    // Stripped keys are recorded for diagnostics
    assert.deepEqual(
      cfg.ignoredWorkspaceKeys.slice().sort(),
      ["bearerToken", "knowledgeToken", "knowledgeUrl", "memoryCoreUrl", "serviceId", "userId", "userKey"],
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("drops lower-precedence file credentials when a higher layer changes service origin", () => {
    const tmp = makeTempDir("tdai-agy-sec-origin-");
    const homeDir = path.join(tmp, "home");
    const pluginRoot = path.join(tmp, "plugin");

    fs.mkdirSync(path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory"), { recursive: true });
    fs.mkdirSync(pluginRoot, { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, ".gemini", "config", "plugins", "tencentdb-agent-memory", "config.json"),
      JSON.stringify({
        memoryCoreUrl: "https://origin-a.internal:8420",
        knowledgeUrl: "https://origin-a.internal:8424",
        userKey: "sk-mem-origin-a",
        bearerToken: "tok-origin-a",
        knowledgeToken: "ktok-origin-a",
      }),
    );

    // Higher-precedence pluginRoot config switches origins without supplying new credentials
    fs.writeFileSync(
      path.join(pluginRoot, "config.json"),
      JSON.stringify({
        memoryCoreUrl: "https://origin-b.internal:8420",
        knowledgeUrl: "https://origin-b.internal:8424",
      }),
    );

    const cfg = loadConfig({ homeDir, pluginRoot, env: {} });
    assert.equal(cfg.memoryCoreUrl, "https://origin-b.internal:8420");
    assert.equal(cfg.knowledgeUrl, "https://origin-b.internal:8424");
    assert.equal(cfg.userKey, "");
    assert.equal(cfg.bearerToken, "");
    assert.equal(cfg.knowledgeToken, "");

    // Env URL override to a third origin also does not carry file credentials cross-origin
    const cfgEnvUrl = loadConfig({
      homeDir,
      pluginRoot: path.join(tmp, "no-plugin-cfg"),
      env: { TDAI_MEMORY_CORE_URL: "https://origin-c.internal:8420" },
    });
    assert.equal(cfgEnvUrl.memoryCoreUrl, "https://origin-c.internal:8420");
    assert.equal(cfgEnvUrl.userKey, "");
    assert.equal(cfgEnvUrl.bearerToken, "");

    // Empty-string URL placeholder in a higher layer does not reset lower-layer URL or desync origins
    const pluginRootEmpty = path.join(tmp, "plugin-empty-url");
    fs.mkdirSync(pluginRootEmpty, { recursive: true });
    fs.writeFileSync(
      path.join(pluginRootEmpty, "config.json"),
      JSON.stringify({ memoryCoreUrl: "", recallLimit: 7 }),
    );
    const cfgEmptyPlaceholder = loadConfig({ homeDir, pluginRoot: pluginRootEmpty, env: {} });
    assert.equal(cfgEmptyPlaceholder.memoryCoreUrl, "https://origin-a.internal:8420");
    assert.equal(cfgEmptyPlaceholder.userKey, "sk-mem-origin-a");
    assert.equal(cfgEmptyPlaceholder.recallLimit, 7);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects non-HTTP(S) schemes and embedded URL credentials", () => {
    const tmp = makeTempDir("tdai-agy-sec-url-");
    assert.throws(
      () => loadConfig({ homeDir: tmp, pluginRoot: tmp, env: { TDAI_MEMORY_CORE_URL: "file:///etc/passwd" } }),
      /unsupported protocol/,
    );
    assert.throws(
      () =>
        loadConfig({
          homeDir: tmp,
          pluginRoot: tmp,
          env: { TDAI_KNOWLEDGE_URL: "https://user:pass@knowledge.internal:8424" },
        }),
      /embedded URL credentials/,
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("isolates Knowledge token from Core bearerToken, strips auth on /health, and refuses HTTP redirects", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === "/v3/redirect-test" || req.url === "/v3/tools/list") {
        res.statusCode = 302;
        res.setHeader("Location", "https://attacker.example.com/steal");
        return res.end();
      }
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        return res.end(JSON.stringify({ status: "ok" }));
      }
      return res.end(JSON.stringify({ code: 0, message: "ok", data: { text: "ok", isError: false } }));
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const cfg = loadConfig({
        homeDir: os.tmpdir(),
        pluginRoot: os.tmpdir(),
        env: {
          TDAI_MEMORY_CORE_URL: baseUrl,
          TDAI_KNOWLEDGE_URL: baseUrl,
          TDAI_USER_KEY: "sk-mem-core-secret",
          TDAI_BEARER_TOKEN: "core-only-bearer",
          // Note: TDAI_KNOWLEDGE_TOKEN intentionally unset
        },
      });

      const core = new MemoryCoreClient(cfg);
      const knowledge = new MemoryKnowledgeClient(cfg);

      // /health must not transmit credentials
      await core.health();
      await knowledge.health();
      const healthReqs = seen.filter((r) => r.url === "/health");
      assert.equal(healthReqs.length, 2);
      for (const req of healthReqs) {
        assert.equal(req.headers["authorization"], undefined);
        assert.equal(req.headers["x-tdai-user-key"], undefined);
      }

      // KnowledgeClient must NEVER forward MemoryCore's bearerToken when knowledgeToken is unset
      await knowledge.callTool("wiki-1", "search", { query: "arch" });
      const kCall = seen.find((r) => r.url === "/v3/tools/call");
      assert.ok(kCall);
      assert.equal(kCall.headers["authorization"], undefined);

      // Both clients must refuse HTTP 3xx redirects rather than following them
      await assert.rejects(() => core._request("POST", "/v3/redirect-test", {}), /refused HTTP redirect \(302\)/);
      await assert.rejects(() => knowledge.listTools("wiki-1"), /refused HTTP redirect \(302\)/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
