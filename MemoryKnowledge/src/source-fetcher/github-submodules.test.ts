import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { createDb } from "../db/client.js";
import { executeTool } from "../engines/code/bridge.js";
import { createKnowledgeModule } from "../module.js";
import { githubSubmodulesEnabled } from "./github-submodules.js";

afterEach(() => { vi.unstubAllEnvs(); });

it("only opts in the listed GitHub HTTPS repositories", () => {
  vi.stubEnv("KNOWLEDGE_GITHUB_SUBMODULES", "");
  expect(githubSubmodulesEnabled("https://github.com/example/checkout.git")).toBe(false);
  vi.stubEnv("KNOWLEDGE_GITHUB_SUBMODULES", "example/other, Example/Checkout");
  expect(githubSubmodulesEnabled("https://github.com/example/checkout.git")).toBe(true);
  expect(githubSubmodulesEnabled("https://github.com/example/checkout-fork")).toBe(false);
  expect(githubSubmodulesEnabled("https://user@github.com/example/checkout.git")).toBe(false);
  expect(githubSubmodulesEnabled("git@github.com:example/checkout.git")).toBe(false);
});

it("publishes only complete checkouts and drops submodule symbols on opt-out or removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "cg-gitlink-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  // Keep both remotes local. Even a broken rewrite must never contact GitHub.
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "gitconfig"));
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  vi.stubEnv("KNOWLEDGE_AUTO_SYNC_ENABLED", "false");
  vi.stubEnv("KNOWLEDGE_GITHUB_SUBMODULES", "example/checkout");
  const { db, raw } = createDb({ path: ":memory:" });
  const mod = createKnowledgeModule({ dataDir: join(root, "data"), db, llmConfig: loadConfig().llm });
  const { cgService } = mod;
  let id: string | undefined;
  try {
    const config = (key: string, value: string) =>
      git(root, "config", "--file", join(root, "gitconfig"), key, value);
    config("user.name", "Fixture");
    config("user.email", "fixture@example.invalid");
    config(`url.${pathToFileURL(root).href}/.insteadOf`, "https://github.com/example/");

    const lib = join(root, "tax.git");
    const app = join(root, "checkout.git");
    for (const repo of [lib, app]) git(root, "init", "-q", "-b", "main", repo);
    writeFileSync(join(lib, "rules.ts"), "export function regionalSalesTax(n: number) { return n * 0.07; }\n");
    git(lib, "add", "rules.ts");
    git(lib, "commit", "-qm", "initial");
    const pinned = git(lib, "rev-parse", "HEAD");
    writeFileSync(join(lib, "rules.ts"), "export const changed = true;\n");
    git(lib, "commit", "-qam", "advance child branch");

    writeFileSync(join(app, ".gitmodules"), '[submodule "tax"]\npath = packages/tax\nurl = ../missing.git\n');
    writeFileSync(join(app, "checkout.ts"),
      'import { regionalSalesTax } from "./packages/tax/rules";\n' +
      'export function invoice(n: number) { return n + regionalSalesTax(n); }\n');
    git(app, "add", "checkout.ts", ".gitmodules");
    git(app, "update-index", "--add", "--cacheinfo", `160000,${pinned},packages/tax`);
    git(app, "commit", "-qm", "pin tax rules");

    const { row } = cgService.create({
      service_id: "test", team_id: "team", repo_url: "https://github.com/example/checkout.git", branch: "main",
    });
    id = row.code_graph_id;
    const key = ["test", "team", id] as const;
    const waitForBuild = () => vi.waitFor(() => {
      const graph = cgService.get(...key)!;
      expect(["ready", "failed"]).toContain(graph.status);
      return graph;
    }, { timeout: 45000 });
    const sync = async (status = "ready") => {
      expect(cgService.sync(...key).kind).toBe("ok");
      const result = await waitForBuild();
      expect(result.status).toBe(status);
      return result;
    };
    const dir = cgService.dirFor(...key);
    const initial = await waitForBuild();
    expect(initial.status).toBe("failed");
    expect(initial.sync_error).toContain("无法检出 GitHub 子模块");
    expect(existsSync(join(dir, "checkout.ts"))).toBe(false);
    expect(cgService.build(...key).kind).toBe("empty_dir");

    git(app, "config", "--file", ".gitmodules", "submodule.tax.url", "../tax.git");
    git(app, "add", ".gitmodules");
    git(app, "commit", "-qm", "restore dependency");
    await sync();
    expect(git(join(dir, "packages/tax"), "rev-parse", "HEAD")).toBe(pinned);
    const callers = () => executeTool(mod.instancePool.get(row.code_graph_id)!, "codegraph_callers", {
      symbol: "regionalSalesTax",
    });
    expect((await callers()).text).toContain("invoice");

    vi.stubEnv("KNOWLEDGE_GITHUB_SUBMODULES", "");
    await sync();
    expect(existsSync(join(dir, "packages/tax/rules.ts"))).toBe(false);
    expect((await callers()).text).not.toContain("invoice");

    // A machine-wide active path filter must not silently omit this project's direct dependency.
    config("submodule.active", "tools/");
    vi.stubEnv("KNOWLEDGE_GITHUB_SUBMODULES", "example/checkout");
    await sync();
    expect((await callers()).text).toContain("invoice");

    writeFileSync(join(app, ".gitmodules"), '[submodule "tax"]\npath = packages/tax\nurl = https://example.org/tax.git\n');
    git(app, "add", ".gitmodules");
    git(app, "commit", "-qm", "unsupported origin");
    expect(git(app, "rev-parse", "HEAD:packages/tax")).toBe(pinned);
    const failure = await sync("failed");
    expect(failure.sync_error).toContain("GitHub HTTPS");
    expect(git(join(dir, "packages/tax"), "rev-parse", "HEAD")).toBe(pinned);

    git(app, "rm", "--cached", "packages/tax");
    git(app, "rm", ".gitmodules");
    git(app, "commit", "-qm", "remove submodule");
    await sync();
    expect(existsSync(join(dir, "packages/tax/rules.ts"))).toBe(false);
    expect((await callers()).text).not.toContain("invoice");
  } finally {
    if (id) cgService.delete("test", "team", id);
    mod.autoSyncScheduler.stop();
    raw.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 150000);
