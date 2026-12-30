import { join, resolve } from "node:path";
import { isInsideRoot } from "./ingest-v2/safe-path.js";

export type WikiPageReadPath = {
  path: string;
  appendMdOnMiss: boolean;
};

export function resolveWikiPageReadPath(
  statePath: string,
  relPath: string,
): WikiPageReadPath | null {
  if (relPath.startsWith("raw/")) {
    const fullPath = join(statePath, relPath);
    const root = join(statePath, "raw");
    if (resolve(fullPath) === resolve(root) || !isInsideRoot(root, fullPath)) return null;
    const appendMdOnMiss = !relPath.endsWith(".md");
    if (appendMdOnMiss && !isInsideRoot(root, `${fullPath}.md`)) return null;
    return { path: fullPath, appendMdOnMiss };
  }

  const cleanPath = relPath.replace(/^wiki\//, "");
  const base = join(statePath, "wiki");
  const fullPath = join(base, cleanPath);
  if (resolve(fullPath) === resolve(base) || !isInsideRoot(base, fullPath)) return null;
  const appendMdOnMiss = !cleanPath.endsWith(".md");
  if (appendMdOnMiss && !isInsideRoot(base, `${fullPath}.md`)) return null;
  return { path: fullPath, appendMdOnMiss };
}
