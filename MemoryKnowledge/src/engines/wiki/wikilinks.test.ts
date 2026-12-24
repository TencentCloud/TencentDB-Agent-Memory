import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cascadeDeleteWikiPagesWithRefs } from "./ingest-v2/cascade.js";
import { createWikiSourceManager } from "./manager.js";

const sample = ["# Sample", "", "```toml", "[[servers]]", 'name = "alpha"', "```", ""].join("\n");

function setupWiki() {
  const root = mkdtempSync(join(tmpdir(), "wiki-links-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "wiki"));
  const servers = join(root, "wiki/servers.md");
  const config = join(root, "wiki/config.md");
  const guide = join(root, "wiki/guide.md");
  writeFileSync(servers, "# Servers\n");
  writeFileSync(config, sample);
  return { root, servers, config, guide };
}

it("only links the guide to Servers, even though the TOML sample contains [[servers]]", () => {
  const { root, guide } = setupWiki();
  writeFileSync(guide, "See [[servers|server list]].\n");
  const manager = createWikiSourceManager(root);
  onTestFinished(() => manager.remove("test"));
  expect(manager.register({ name: "test", path: root }).status).toBe("ready");

  expect(manager.graph("test").edges).toEqual([{ source: "guide", target: "servers", weight: 1 }]);
  const result = manager.search("test", "sample").results.find((page) => page.path === "wiki/config.md");
  expect(result?.related).toEqual([]);
});

it("only unwraps real links to the deleted page before and after a code block", async () => {
  const { root, servers, config, guide } = setupWiki();
  const block = ["  ~~~~text", "~~~", "```", "[[servers|example]]", "~~~~~  ", ""].join("\r\n");
  writeFileSync(guide, "See [[Servers|server list]].\r\n" + block + "[[servers]] and [[other]]\r\n");

  const result = await cascadeDeleteWikiPagesWithRefs(root, [servers]);

  expect(result.rewrittenFiles).toBe(1);
  expect(readFileSync(config, "utf8")).toBe(sample);
  expect(readFileSync(guide, "utf8")).toBe("See server list.\r\n" + block + "servers and [[other]]\r\n");
});

it("keeps the rest of the page literal when a code fence is left open", async () => {
  const { root, servers, guide } = setupWiki();
  const block = "````md\n```\n[[servers]]\n";
  writeFileSync(guide, "[[servers]]\n" + block);

  await cascadeDeleteWikiPagesWithRefs(root, [servers]);

  expect(readFileSync(guide, "utf8")).toBe("servers\n" + block);
});
