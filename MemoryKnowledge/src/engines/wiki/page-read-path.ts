import { join } from "node:path";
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
    if (!isInsideRoot(join(statePath, "raw"), fullPath)) return null;
    return { path: fullPath, appendMdOnMiss: !relPath.endsWith(".md") };
  }

  const cleanPath = relPath.replace(/^wiki\//, "");
  const base = join(statePath, "wiki");
  const fullPath = join(base, cleanPath);
  if (!isInsideRoot(base, fullPath)) return null;
  return { path: fullPath, appendMdOnMiss: !cleanPath.endsWith(".md") };
}
