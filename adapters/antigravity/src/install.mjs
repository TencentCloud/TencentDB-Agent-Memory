import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_CONFIG,
  PLUGIN_NAME,
  PLUGIN_ROOT,
  getGlobalPluginDir,
  loadConfig,
  maskSecret,
} from "./config.mjs";
import { MemoryCoreClient } from "./core-client.mjs";
import { MemoryKnowledgeClient } from "./knowledge-client.mjs";

const RUNTIME_FILES = [
  "plugin.json",
  "hooks.json",
  "package.json",
  "config.example.json",
  "rules/AGENTS.md",
  "skills/memory-hub/SKILL.md",
  "src/config.mjs",
  "src/core-client.mjs",
  "src/knowledge-client.mjs",
  "src/transcript.mjs",
  "src/hook.mjs",
  "src/mcp-server.mjs",
  "src/install.mjs",
];

export function resolveInstallDir({
  scope = "global",
  workspaceDir = process.cwd(),
  targetDir,
  homeDir = os.homedir(),
} = {}) {
  if (targetDir) return path.resolve(targetDir);
  if (scope === "workspace") {
    return path.join(path.resolve(workspaceDir), ".agents", "plugins", PLUGIN_NAME);
  }
  return getGlobalPluginDir(homeDir);
}

/**
 * Install the Antigravity native plugin bundle to either:
 *   - Global:    ~/.gemini/config/plugins/tencentdb-agent-memory
 *   - Workspace: <workspace>/.agents/plugins/tencentdb-agent-memory
 *
 * Works identically on Windows, macOS, and Linux (pure Node.js, zero shell dependency).
 */
export function installPlugin({
  scope = "global",
  workspaceDir = process.cwd(),
  targetDir,
  homeDir = os.homedir(),
  sourceRoot = PLUGIN_ROOT,
  configOverrides = {},
  forceConfig = false,
} = {}) {
  const destDir = resolveInstallDir({ scope, workspaceDir, targetDir, homeDir });
  fs.mkdirSync(destDir, { recursive: true });

  for (const rel of RUNTIME_FILES) {
    const src = path.join(sourceRoot, rel);
    const dst = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  // Write mcp_config.json with absolute path to mcp-server.mjs so App 2.0 / IDE / CLI
  // can spawn the Stdio MCP server reliably regardless of working directory.
  const mcpServerPath = path.join(destDir, "src", "mcp-server.mjs");
  const mcpConfig = {
    mcpServers: {
      [PLUGIN_NAME]: {
        command: "node",
        args: [mcpServerPath],
      },
    },
  };
  fs.writeFileSync(path.join(destDir, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");

  // Create or merge config.json (preserving existing user settings on upgrade unless forceConfig is set)
  const configPath = path.join(destDir, "config.json");
  const hasExplicitOverrides = Object.values(configOverrides).some((v) => v !== undefined && v !== "");
  let existing = {};
  if (!forceConfig && fs.existsSync(configPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {
      existing = {};
    }
  }

  if (forceConfig || hasExplicitOverrides || !fs.existsSync(configPath)) {
    const nextConfig = {
      memoryCoreUrl: configOverrides.memoryCoreUrl ?? existing.memoryCoreUrl ?? DEFAULT_CONFIG.memoryCoreUrl,
      knowledgeUrl: configOverrides.knowledgeUrl ?? existing.knowledgeUrl ?? DEFAULT_CONFIG.knowledgeUrl,
      serviceId: configOverrides.serviceId ?? existing.serviceId ?? DEFAULT_CONFIG.serviceId,
      userKey: configOverrides.userKey ?? existing.userKey ?? "",
      bearerToken: configOverrides.bearerToken ?? existing.bearerToken ?? "",
      knowledgeToken: configOverrides.knowledgeToken ?? existing.knowledgeToken ?? "",
      teamId: configOverrides.teamId ?? existing.teamId ?? "",
      agentId: configOverrides.agentId ?? existing.agentId ?? "",
      userId: configOverrides.userId ?? existing.userId ?? "",
      taskId: configOverrides.taskId ?? existing.taskId ?? DEFAULT_CONFIG.taskId,
      hookTimeoutMs: existing.hookTimeoutMs ?? DEFAULT_CONFIG.hookTimeoutMs,
      mcpTimeoutMs: existing.mcpTimeoutMs ?? DEFAULT_CONFIG.mcpTimeoutMs,
      recallLimit: existing.recallLimit ?? DEFAULT_CONFIG.recallLimit,
      skillCharBudget: existing.skillCharBudget ?? DEFAULT_CONFIG.skillCharBudget,
      skillCapture: existing.skillCapture ?? DEFAULT_CONFIG.skillCapture,
    };

    fs.writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(configPath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod
      }
    }
  }

  return {
    destDir,
    configPath,
    mcpServerPath,
  };
}

export function uninstallPlugin({
  scope = "global",
  workspaceDir = process.cwd(),
  targetDir,
  homeDir = os.homedir(),
} = {}) {
  const destDir = resolveInstallDir({ scope, workspaceDir, targetDir, homeDir });
  if (!fs.existsSync(destDir)) {
    return { destDir, removed: false };
  }
  fs.rmSync(destDir, { recursive: true, force: true });
  return { destDir, removed: true };
}

/**
 * Validate plugin manifest files (plugin.json, hooks.json, mcp_config.json) against
 * official Antigravity plugin conventions.
 */
export function validatePluginBundle(dir = PLUGIN_ROOT) {
  const errors = [];
  const allowedPluginFields = new Set([
    "name",
    "displayName",
    "description",
    "version",
    "author",
    "homepage",
    "repository",
    "suggestedPrompts",
    "logo",
    "disabled",
  ]);

  const pluginJsonPath = path.join(dir, "plugin.json");
  if (!fs.existsSync(pluginJsonPath)) {
    errors.push("Missing plugin.json");
  } else {
    try {
      const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, "utf8"));
      if (!manifest.name || typeof manifest.name !== "string") {
        errors.push("plugin.json: missing string 'name'");
      }
      for (const key of Object.keys(manifest)) {
        if (!allowedPluginFields.has(key)) {
          errors.push(`plugin.json: unknown top-level field '${key}'`);
        }
      }
    } catch (err) {
      errors.push(`plugin.json: invalid JSON (${err.message})`);
    }
  }

  const hooksJsonPath = path.join(dir, "hooks.json");
  if (!fs.existsSync(hooksJsonPath)) {
    errors.push("Missing root hooks.json");
  } else {
    try {
      const hooks = JSON.parse(fs.readFileSync(hooksJsonPath, "utf8"));
      const hookNames = Object.keys(hooks);
      if (hookNames.length === 0) {
        errors.push("hooks.json: must define at least one named hook");
      }
      for (const name of hookNames) {
        const spec = hooks[name];
        for (const flatEvent of ["SessionStart", "PreInvocation", "Stop"]) {
          if (spec[flatEvent] !== undefined) {
            if (!Array.isArray(spec[flatEvent])) {
              errors.push(`hooks.json: ${name}.${flatEvent} must be an array`);
            } else {
              for (const handler of spec[flatEvent]) {
                if (typeof handler.command !== "string" || !handler.command.trim()) {
                  errors.push(`hooks.json: ${name}.${flatEvent} handler missing 'command'`);
                }
              }
            }
          }
        }
      }
    } catch (err) {
      errors.push(`hooks.json: invalid JSON (${err.message})`);
    }
  }

  const mcpJsonPath = path.join(dir, "mcp_config.json");
  if (!fs.existsSync(mcpJsonPath)) {
    errors.push("Missing mcp_config.json");
  } else {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpJsonPath, "utf8"));
      if (!mcp.mcpServers || typeof mcp.mcpServers !== "object" || Object.keys(mcp.mcpServers).length === 0) {
        errors.push("mcp_config.json: must define mcpServers");
      }
    } catch (err) {
      errors.push(`mcp_config.json: invalid JSON (${err.message})`);
    }
  }

  return { ok: errors.length === 0, errors };
}

export async function runDoctor({
  pluginDir = PLUGIN_ROOT,
  env = process.env,
  homeDir = os.homedir(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const bundleCheck = validatePluginBundle(pluginDir);
  const cfg = loadConfig({ env, pluginRoot: pluginDir, homeDir });
  const core = new MemoryCoreClient(cfg, { fetchImpl, timeoutMs: 5000 });
  const knowledge = new MemoryKnowledgeClient(cfg, { fetchImpl, timeoutMs: 5000 });

  const [coreHealth, knowledgeHealth, identityRes] = await Promise.allSettled([
    core.health(),
    knowledge.health(),
    core.resolveIdentity({ bypassCache: true }),
  ]);

  let knowledgeResources = [];
  if (identityRes.status === "fulfilled" && (identityRes.value.teamId || identityRes.value.agentId)) {
    try {
      knowledgeResources = await core.discoverKnowledgeResources({ identity: identityRes.value });
    } catch {
      knowledgeResources = [];
    }
  }

  return {
    nodeVersion: process.version,
    platform: process.platform,
    bundle: bundleCheck,
    config: {
      memoryCoreUrl: cfg.memoryCoreUrl,
      knowledgeUrl: cfg.knowledgeUrl,
      serviceId: cfg.serviceId,
      userKey: maskSecret(cfg.userKey) || "(not set)",
      loadedFiles: cfg.loadedFiles,
    },
    memoryCoreHealth:
      coreHealth.status === "fulfilled"
        ? { ok: true }
        : { ok: false, error: coreHealth.reason?.message || String(coreHealth.reason) },
    memoryKnowledgeHealth:
      knowledgeHealth.status === "fulfilled"
        ? { ok: true }
        : { ok: false, error: knowledgeHealth.reason?.message || String(knowledgeHealth.reason) },
    identity:
      identityRes.status === "fulfilled"
        ? identityRes.value
        : { error: identityRes.reason?.message || String(identityRes.reason) },
    knowledgeResourcesCount: knowledgeResources.length,
  };
}

function parseArgs(argv) {
  const opts = {
    action: "install",
    scope: "global",
    workspaceDir: process.cwd(),
    targetDir: undefined,
    forceConfig: false,
    configOverrides: {},
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "--doctor":
        opts.action = "doctor";
        break;
      case "--uninstall":
        opts.action = "uninstall";
        break;
      case "--scope":
        opts.scope = next();
        break;
      case "--workspace":
        opts.workspaceDir = next();
        break;
      case "--target":
        opts.targetDir = next();
        break;
      case "--force-config":
        opts.forceConfig = true;
        break;
      case "--core-url":
        opts.configOverrides.memoryCoreUrl = next();
        break;
      case "--knowledge-url":
        opts.configOverrides.knowledgeUrl = next();
        break;
      case "--service-id":
        opts.configOverrides.serviceId = next();
        break;
      case "--user-key":
        opts.configOverrides.userKey = next();
        break;
      case "--bearer-token":
        opts.configOverrides.bearerToken = next();
        break;
      case "--knowledge-token":
        opts.configOverrides.knowledgeToken = next();
        break;
      case "--team-id":
        opts.configOverrides.teamId = next();
        break;
      case "--agent-id":
        opts.configOverrides.agentId = next();
        break;
      case "--user-id":
        opts.configOverrides.userId = next();
        break;
      case "--task-id":
        opts.configOverrides.taskId = next();
        break;
      case "--help":
      case "-h":
        opts.action = "help";
        break;
      default:
        break;
    }
  }
  return opts;
}

function printHelp() {
  console.log(`TencentDB Agent Memory — Google Antigravity Plugin Installer

Usage:
  node ./src/install.mjs [options]

Actions:
  (default)             Install or update the plugin bundle
  --doctor              Validate bundle, connectivity (:8420 & :8424), and identity binding
  --uninstall           Remove the installed plugin directory

Options:
  --scope <scope>       Install scope: global (default) or workspace
  --workspace <dir>     Workspace root when --scope workspace (defaults to cwd)
  --target <dir>        Custom install directory override
  --core-url <url>      MemoryCore URL (default: http://127.0.0.1:8420)
  --knowledge-url <url> MemoryKnowledge URL (default: http://127.0.0.1:8424)
  --service-id <id>     x-tdai-service-id header value (default: default)
  --user-key <key>      Business user key (sk-mem-...) for Agent Loadout resolution
  --bearer-token <tok>  Optional Layer-1 Authorization Bearer token for MemoryCore
  --knowledge-token <t> Optional Bearer token for MemoryKnowledge
  --team-id <id>        Optional explicit team_id override
  --agent-id <id>       Optional explicit agent_id override
  --user-id <id>        Optional explicit user_id override
  --task-id <id>        Optional explicit task_id override (default: default)
  --force-config        Overwrite existing config.json instead of preserving values
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.action === "help") {
    printHelp();
    return;
  }

  if (opts.action === "uninstall") {
    const res = uninstallPlugin(opts);
    console.log(res.removed ? `Removed plugin from: ${res.destDir}` : `No plugin installed at: ${res.destDir}`);
    return;
  }

  if (opts.action === "doctor") {
    const installedDir = resolveInstallDir(opts);
    const dirToCheck = fs.existsSync(path.join(installedDir, "plugin.json")) ? installedDir : PLUGIN_ROOT;
    const report = await runDoctor({ pluginDir: dirToCheck });
    console.log(JSON.stringify(report, null, 2));
    if (!report.bundle.ok || !report.memoryCoreHealth.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const res = installPlugin(opts);
  const check = validatePluginBundle(res.destDir);
  console.log(`Installed TencentDB Agent Memory plugin to: ${res.destDir}`);
  console.log(`Config file: ${res.configPath}`);
  console.log(`MCP server:  ${res.mcpServerPath}`);
  if (!check.ok) {
    console.error(`Bundle validation warnings: ${check.errors.join("; ")}`);
    process.exitCode = 1;
    return;
  }
  console.log("Next step: run `node ./src/install.mjs --doctor` to verify MemoryCore (:8420) & MemoryKnowledge (:8424).");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
