import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pLimit from "p-limit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitCandidates } from "./index.js";
import type { LlmClient } from "./llm.js";

function page(title: string, body: string, sources: string[], extra = ""): string {
  const srcList = sources.map((s) => `  - ${s}`).join("\n");
  return `---\ntype: concept\ntitle: ${title}\nsources:\n${srcList}\n${extra}---\n\n${body}\n`;
}

function seedPage(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf-8");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("commitCandidates", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tdai-wiki-commit-"));
    mkdirSync(join(root, "wiki", "concepts"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("merges distinct pages concurrently up to pageConcurrency and preserves deterministic order", async () => {
    for (const name of ["p1", "p2", "p3", "p4"]) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const delays: Record<string, number> = { p1: 80, p2: 15, p3: 60, p4: 10 };

    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*(p\d)/);
        const name = match?.[1] ?? "unknown";
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(delays[name] ?? 20);
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = ["p1", "p2", "p3", "p4"].map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const result = await commitCandidates(root, allCandidates, llm, {
      pageConcurrency: 2,
      skipLog: true,
    });

    expect(maxInFlight).toBe(2);
    expect(result.mergeErrors).toEqual([]);
    expect(result.written).toEqual([
      "wiki/concepts/p1.md",
      "wiki/concepts/p2.md",
      "wiki/concepts/p3.md",
      "wiki/concepts/p4.md",
    ]);
  });

  it("defaults to serial execution when pageConcurrency is omitted", async () => {
    for (const name of ["a", "b", "c"]) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*([abc])/);
        const name = match?.[1] ?? "a";
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(20);
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = ["a", "b", "c"].map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const result = await commitCandidates(root, allCandidates, llm, { skipLog: true });
    expect(maxInFlight).toBe(1);
    expect(result.written).toEqual([
      "wiki/concepts/a.md",
      "wiki/concepts/b.md",
      "wiki/concepts/c.md",
    ]);
  });

  it("respects globalLlmLimit even when pageConcurrency is higher", async () => {
    for (const name of ["g1", "g2", "g3", "g4"]) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*(g\d)/);
        const name = match?.[1] ?? "g1";
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(30);
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = ["g1", "g2", "g3", "g4"].map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const result = await commitCandidates(root, allCandidates, llm, {
      pageConcurrency: 4,
      globalLlmLimit: pLimit(2),
      skipLog: true,
    });

    expect(maxInFlight).toBe(2);
    expect(result.mergeErrors).toEqual([]);
    expect(result.written).toHaveLength(4);
  });

  it("keeps merges for the same relPath strictly serial and ordered", async () => {
    seedPage(root, "wiki/concepts/shared.md", page("shared", "v0", ["s0.md"]));

    const seenExisting: string[] = [];
    let samePageInFlight = 0;
    let maxSamePageInFlight = 0;

    const llm: LlmClient = {
      async chat({ prompt }) {
        samePageInFlight++;
        maxSamePageInFlight = Math.max(maxSamePageInFlight, samePageInFlight);
        try {
          await sleep(15);
          if (prompt.includes("v0") && !prompt.includes("v1-merged")) {
            seenExisting.push("v0");
            return page("shared", "v1-merged", ["s0.md", "s1.md"]);
          }
          seenExisting.push("v1-merged");
          return page("shared", "v2-merged", ["s0.md", "s1.md", "s2.md"]);
        } finally {
          samePageInFlight--;
        }
      },
    };

    const result = await commitCandidates(
      root,
      [
        {
          sourceFilename: "s1.md",
          candidates: new Map([["wiki/concepts/shared.md", page("shared", "add1", ["s1.md"])]]),
        },
        {
          sourceFilename: "s2.md",
          candidates: new Map([["wiki/concepts/shared.md", page("shared", "add2", ["s2.md"])]]),
        },
      ],
      llm,
      { pageConcurrency: 4, skipLog: true },
    );

    expect(maxSamePageInFlight).toBe(1);
    expect(seenExisting).toEqual(["v0", "v1-merged"]);
    expect(result.written).toEqual(["wiki/concepts/shared.md"]);
    const finalContent = readFileSync(join(root, "wiki/concepts/shared.md"), "utf-8");
    expect(finalContent).toContain("v2-merged");
    expect(finalContent).toContain("s1.md");
    expect(finalContent).toContain("s2.md");
  });

  it("preserves locked-page skipping, failure isolation, and traversal blocking", async () => {
    seedPage(root, "wiki/concepts/locked.md", page("locked", "hand edited", ["old.md"], "locked: true\n"));
    seedPage(root, "wiki/concepts/fail.md", page("fail", "old fail", ["old.md"]));
    seedPage(root, "wiki/concepts/ok.md", page("ok", "old ok", ["old.md"]));

    const llm: LlmClient = {
      async chat({ prompt }) {
        if (prompt.includes("title: fail")) throw new Error("boom");
        if (prompt.includes("title: locked")) throw new Error("locked page must not call LLM");
        return page("ok", "merged ok", ["old.md", "ok.md"]);
      },
    };

    const result = await commitCandidates(
      root,
      [
        {
          sourceFilename: "escape.md",
          candidates: new Map([["../outside.md", page("outside", "evil", ["escape.md"])]]),
        },
        {
          sourceFilename: "locked.md",
          candidates: new Map([["wiki/concepts/locked.md", page("locked", "overwrite", ["locked.md"])]]),
        },
        {
          sourceFilename: "fail.md",
          candidates: new Map([["wiki/concepts/fail.md", page("fail", "new fail", ["fail.md"])]]),
        },
        {
          sourceFilename: "ok.md",
          candidates: new Map([["wiki/concepts/ok.md", page("ok", "new ok", ["ok.md"])]]),
        },
      ],
      llm,
      { pageConcurrency: 4, skipLog: true },
    );

    expect(result.written).toEqual(["wiki/concepts/ok.md"]);
    expect(result.mergeErrors).toHaveLength(2);
    expect(result.mergeErrors[0].relPath).toBe("../outside.md");
    expect(result.mergeErrors[0].error).toContain("path escapes project root");
    expect(result.mergeErrors[1].relPath).toBe("wiki/concepts/fail.md");
    expect(result.mergeErrors[1].error).toContain("boom");
    expect(readFileSync(join(root, "wiki/concepts/locked.md"), "utf-8")).toContain("hand edited");
    expect(readFileSync(join(root, "wiki/concepts/ok.md"), "utf-8")).toContain("merged ok");
  });
});
