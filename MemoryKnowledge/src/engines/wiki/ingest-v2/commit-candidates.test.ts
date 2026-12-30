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

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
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
    const names = ["p1", "p2", "p3", "p4"];
    for (const name of names) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    const gates = new Map(names.map((n) => [n, deferred()]));
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*(p\d)/);
        const name = match?.[1] ?? "unknown";
        started.push(name);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gates.get(name)!.promise;
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = names.map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const pending = commitCandidates(root, allCandidates, llm, {
      pageConcurrency: 2,
      skipLog: true,
    });

    await flushMicrotasks();
    // Only two pages should be in flight at once.
    expect(started).toEqual(["p1", "p2"]);
    expect(maxInFlight).toBe(2);

    // Finish p2 before p1 to verify deterministic output ordering.
    gates.get("p2")!.resolve();
    await flushMicrotasks();
    expect(started).toEqual(["p1", "p2", "p3"]);

    gates.get("p3")!.resolve();
    await flushMicrotasks();
    expect(started).toEqual(["p1", "p2", "p3", "p4"]);

    gates.get("p4")!.resolve();
    gates.get("p1")!.resolve();

    const result = await pending;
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
    const names = ["a", "b", "c"];
    for (const name of names) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    const gates = new Map(names.map((n) => [n, deferred()]));
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*([abc])/);
        const name = match?.[1] ?? "a";
        started.push(name);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gates.get(name)!.promise;
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = names.map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const pending = commitCandidates(root, allCandidates, llm, { skipLog: true });

    await flushMicrotasks();
    expect(started).toEqual(["a"]);
    gates.get("a")!.resolve();

    await flushMicrotasks();
    expect(started).toEqual(["a", "b"]);
    gates.get("b")!.resolve();

    await flushMicrotasks();
    expect(started).toEqual(["a", "b", "c"]);
    gates.get("c")!.resolve();

    const result = await pending;
    expect(maxInFlight).toBe(1);
    expect(result.written).toEqual([
      "wiki/concepts/a.md",
      "wiki/concepts/b.md",
      "wiki/concepts/c.md",
    ]);
  });

  it("respects globalLlmLimit even when pageConcurrency is higher", async () => {
    const names = ["g1", "g2", "g3", "g4"];
    for (const name of names) {
      seedPage(root, `wiki/concepts/${name}.md`, page(name, `old ${name}`, ["old.md"]));
    }

    const gates = new Map(names.map((n) => [n, deferred()]));
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const llm: LlmClient = {
      async chat({ prompt }) {
        const match = prompt.match(/title:\s*(g\d)/);
        const name = match?.[1] ?? "g1";
        started.push(name);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await gates.get(name)!.promise;
          return page(name, `merged ${name}`, ["old.md", `${name}.md`]);
        } finally {
          inFlight--;
        }
      },
    };

    const allCandidates = names.map((name) => ({
      sourceFilename: `${name}.md`,
      candidates: new Map([[`wiki/concepts/${name}.md`, page(name, `new ${name}`, [`${name}.md`])]]),
    }));

    const pending = commitCandidates(root, allCandidates, llm, {
      pageConcurrency: 4,
      globalLlmLimit: pLimit(2),
      skipLog: true,
    });

    await flushMicrotasks();
    expect(started).toHaveLength(2);
    expect(maxInFlight).toBe(2);

    for (const g of gates.values()) g.resolve();
    const result = await pending;
    expect(maxInFlight).toBe(2);
    expect(result.mergeErrors).toEqual([]);
    expect(result.written).toHaveLength(4);
  });

  it("keeps merges for the same relPath (including case variants) strictly serial and ordered", async () => {
    seedPage(root, "wiki/concepts/Foo.md", page("Foo", "v0", ["s0.md"]));

    const seenExisting: string[] = [];
    const gate = deferred();
    let samePageInFlight = 0;
    let maxSamePageInFlight = 0;

    const llm: LlmClient = {
      async chat({ prompt }) {
        samePageInFlight++;
        maxSamePageInFlight = Math.max(maxSamePageInFlight, samePageInFlight);
        try {
          if (prompt.includes("v0") && !prompt.includes("v1-merged")) {
            seenExisting.push("v0");
            await gate.promise;
            return page("Foo", "v1-merged", ["s0.md", "s1.md"]);
          }
          seenExisting.push("v1-merged");
          return page("Foo", "v2-merged", ["s0.md", "s1.md", "s2.md"]);
        } finally {
          samePageInFlight--;
        }
      },
    };

    const pending = commitCandidates(
      root,
      [
        {
          sourceFilename: "s1.md",
          candidates: new Map([["wiki/concepts/Foo.md", page("Foo", "add1", ["s1.md"])]]),
        },
        {
          sourceFilename: "s2.md",
          candidates: new Map([["wiki/concepts/foo.md", page("Foo", "add2", ["s2.md"])]]),
        },
      ],
      llm,
      { pageConcurrency: 4, skipLog: true },
    );

    await flushMicrotasks();
    expect(seenExisting).toEqual(["v0"]);
    expect(maxSamePageInFlight).toBe(1);
    gate.resolve();

    const result = await pending;
    expect(maxSamePageInFlight).toBe(1);
    expect(seenExisting).toEqual(["v0", "v1-merged"]);
    expect(result.written).toEqual(["wiki/concepts/Foo.md"]);
    const finalContent = readFileSync(join(root, "wiki/concepts/Foo.md"), "utf-8");
    expect(finalContent).toContain("v2-merged");
    expect(finalContent).toContain("s1.md");
    expect(finalContent).toContain("s2.md");
  });

  it("isolates page read failures, locked pages, merge errors, and traversal attempts", async () => {
    // Create a directory at a page path so readFileSync deterministically throws EISDIR.
    mkdirSync(join(root, "wiki", "concepts", "unreadable.md"), { recursive: true });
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
          sourceFilename: "unreadable.md",
          candidates: new Map([["wiki/concepts/unreadable.md", page("unreadable", "new", ["unreadable.md"])]]),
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
    expect(result.mergeErrors).toHaveLength(3);
    expect(result.mergeErrors[0].relPath).toBe("../outside.md");
    expect(result.mergeErrors[0].error).toContain("path escapes project root");
    expect(result.mergeErrors[1].relPath).toBe("wiki/concepts/unreadable.md");
    expect(result.mergeErrors[1].error).toMatch(/EISDIR/i);
    expect(result.mergeErrors[2].relPath).toBe("wiki/concepts/fail.md");
    expect(result.mergeErrors[2].error).toContain("boom");
    expect(readFileSync(join(root, "wiki/concepts/locked.md"), "utf-8")).toContain("hand edited");
    expect(readFileSync(join(root, "wiki/concepts/ok.md"), "utf-8")).toContain("merged ok");
  });
});
