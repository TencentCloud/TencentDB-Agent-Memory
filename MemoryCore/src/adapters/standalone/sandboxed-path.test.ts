import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveSandboxedPath } from "./sandboxed-path.js";

describe("resolveSandboxedPath", () => {
  const workspace = path.join(path.sep === "\\" ? "C:\\tmp" : "/tmp", "work");

  it("allows the workspace root and nested files", () => {
    expect(resolveSandboxedPath(workspace, ".")).toBe(path.resolve(workspace));
    expect(resolveSandboxedPath(workspace, "notes/today.md")).toBe(
      path.resolve(workspace, "notes/today.md"),
    );
  });

  it("rejects parent traversal and sibling-prefix paths", () => {
    expect(resolveSandboxedPath(workspace, "../work-evil/secret.txt")).toBeNull();
    expect(resolveSandboxedPath(workspace, "../../outside.txt")).toBeNull();
    expect(resolveSandboxedPath(workspace, "notes/../../work-evil/secret.txt")).toBeNull();
  });
});
