import path from "node:path";

// Keep tool file operations inside the workspace root, including a sibling whose name shares its prefix.
export function resolveSandboxedPath(workspaceDir: string, relativePath: string): string | null {
  const root = path.resolve(workspaceDir);
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative === "") {
    return resolved;
  }
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}
