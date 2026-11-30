import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { findWorkspaceConfigPath, loadConfig, maskSecret } from "../src/config.mjs";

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
});
