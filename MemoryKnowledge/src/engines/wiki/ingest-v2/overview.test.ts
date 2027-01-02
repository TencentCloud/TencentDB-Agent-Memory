import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateOverview } from "./overview.js";
import type { LlmClient } from "./llm.js";

describe("generateOverview", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tdai-wiki-overview-"));
    mkdirSync(join(root, "wiki", "concepts"), { recursive: true });
    mkdirSync(join(root, "wiki", "entities"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("includes page descriptions and sorts entries deterministically by title", async () => {
    writeFileSync(
      join(root, "wiki", "entities", "zeta.md"),
      "---\ntype: entity\ntitle: Zeta\ndescription: Distributed cache engine\n---\n\nBody\n",
      "utf-8",
    );
    writeFileSync(
      join(root, "wiki", "concepts", "alpha.md"),
      "---\ntype: concept\ntitle: Alpha\n---\n\nNo description\n",
      "utf-8",
    );

    let capturedPrompt = "";
    const llm: LlmClient = {
      async chat({ prompt }) {
        capturedPrompt = prompt;
        return "Overview connecting [[Alpha]] and [[Zeta]].";
      },
    };

    const wrote = await generateOverview(root, llm);
    expect(wrote).toBe(true);
    expect(capturedPrompt).toContain("- Alpha [concept]\n- Zeta [entity] - Distributed cache engine");

    const overview = readFileSync(join(root, "wiki", "overview.md"), "utf-8");
    expect(overview).toContain("type: overview");
    expect(overview).toContain("Overview connecting [[Alpha]] and [[Zeta]].");
  });

  it("skips overview generation when fewer than two pages exist", async () => {
    writeFileSync(
      join(root, "wiki", "concepts", "only.md"),
      "---\ntype: concept\ntitle: Only\n---\n\nBody\n",
      "utf-8",
    );

    let called = false;
    const llm: LlmClient = {
      async chat() {
        called = true;
        return "Should not happen";
      },
    };

    expect(await generateOverview(root, llm)).toBe(false);
    expect(called).toBe(false);
  });
});
