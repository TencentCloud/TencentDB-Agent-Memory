import { describe, expect, it } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { resolveProjectRoot } from "../trace-archive.js";

describe("resolveProjectRoot", () => {
  it("returns a native project root for paths containing spaces", () => {
    const projectRoot = path.join(path.resolve("."), "foo bar", "project");
    const metaUrl = pathToFileURL(path.join(projectRoot, "src", "index.ts")).href;

    const resolved = resolveProjectRoot(metaUrl);

    expect(resolved).toBe(projectRoot);
    expect(resolved).not.toContain("%20");
  });
});
