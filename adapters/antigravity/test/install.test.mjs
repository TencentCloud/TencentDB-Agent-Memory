import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { PLUGIN_ROOT } from "../src/config.mjs";
import { installPlugin, uninstallPlugin, validatePluginBundle } from "../src/install.mjs";

describe("installer and plugin bundle validation", () => {
  it("validates the repository plugin bundle against Antigravity schema constraints", () => {
    const check = validatePluginBundle(PLUGIN_ROOT);
    assert.equal(check.ok, true, `Expected valid bundle, got errors: ${check.errors.join(", ")}`);
  });

  it("installs to global and workspace scopes with resolved MCP path and uninstalls cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tdai-agy-inst-"));
    const homeDir = path.join(tmp, "home");
    const workspaceDir = path.join(tmp, "my-workspace");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    // Global install
    const globalRes = installPlugin({
      scope: "global",
      homeDir,
      configOverrides: {
        memoryCoreUrl: "http://127.0.0.1:8420",
        knowledgeUrl: "http://127.0.0.1:8424",
        userKey: "sk-mem-test-key-0001",
      },
    });
    assert.equal(fs.existsSync(path.join(globalRes.destDir, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(globalRes.destDir, "hooks.json")), true);
    assert.equal(fs.existsSync(path.join(globalRes.destDir, "rules", "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(globalRes.destDir, "skills", "memory-hub", "SKILL.md")), true);

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(globalRes.destDir, "mcp_config.json"), "utf8"));
    assert.equal(mcpCfg.mcpServers["tencentdb-agent-memory"].command, "node");
    assert.equal(
      mcpCfg.mcpServers["tencentdb-agent-memory"].args[0],
      path.join(globalRes.destDir, "src", "mcp-server.mjs"),
    );

    const savedCfg = JSON.parse(fs.readFileSync(globalRes.configPath, "utf8"));
    assert.equal(savedCfg.userKey, "sk-mem-test-key-0001");

    // Upgrade without --force-config preserves existing userKey
    installPlugin({
      scope: "global",
      homeDir,
      configOverrides: { memoryCoreUrl: "http://127.0.0.1:9420" },
    });
    const upgradedCfg = JSON.parse(fs.readFileSync(globalRes.configPath, "utf8"));
    assert.equal(upgradedCfg.userKey, "sk-mem-test-key-0001");
    assert.equal(upgradedCfg.memoryCoreUrl, "http://127.0.0.1:9420");

    assert.equal(validatePluginBundle(globalRes.destDir).ok, true);

    // Workspace install
    const wsRes = installPlugin({ scope: "workspace", workspaceDir });
    assert.equal(
      wsRes.destDir,
      path.join(workspaceDir, ".agents", "plugins", "tencentdb-agent-memory"),
    );
    assert.equal(validatePluginBundle(wsRes.destDir).ok, true);

    // Uninstall
    const rmRes = uninstallPlugin({ scope: "global", homeDir });
    assert.equal(rmRes.removed, true);
    assert.equal(fs.existsSync(globalRes.destDir), false);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
