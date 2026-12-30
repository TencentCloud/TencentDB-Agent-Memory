/**
 * tdai_read_file tool — reads memory pipeline artifacts (persona.md,
 * scene_blocks/*.md, ...) by relative path via SDK MemoryFileReader
 * (POST /v2/cos/secret + STS GET). COS STS bypass; independent of MemoryClient.
 */

import type { MemoryFileReader } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

interface Logger {
  debug?: (msg: string) => void;
  warn: (msg: string) => void;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

/**
 * Mirrors `normalizeAndValidateReadCosPath` in `MemoryCore/src/core/tools/read-cos.ts`.
 * Kept local because `openclaw-plugin` is a standalone package with `rootDir: "."`.
 */
function normalizeAndValidateReadCosPath(
  path: string,
): { normalizedPath: string; error: "empty" | "invalid" | null } {
  if (!path || typeof path !== "string" || path.trim().length === 0) {
    return { normalizedPath: "", error: "empty" };
  }
  if (CONTROL_CHAR_RE.test(path)) {
    return { normalizedPath: "", error: "invalid" };
  }
  if (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(path)
  ) {
    return { normalizedPath: "", error: "invalid" };
  }
  // Align with ScopedStorageBackend.key() (src/core/storage/adapter.ts) which normalizes '\' to '/'.
  const normalizedPath = path.replace(/\\+/g, "/").replace(/\/+/g, "/");
  if (normalizedPath.split("/").some((segment) => segment === "..")) {
    return { normalizedPath: "", error: "invalid" };
  }
  return { normalizedPath, error: null };
}

export async function handleReadCos(
  reader: MemoryFileReader,
  params: { path: string },
  logger?: Logger,
) {
  const { path } = params;

  const { normalizedPath, error } = normalizeAndValidateReadCosPath(path);
  if (error === "empty") {
    return { content: [{ type: "text" as const, text: "Path cannot be empty." }] };
  }
  if (error === "invalid") {
    return { content: [{ type: "text" as const, text: `Invalid path: "${path}"` }] };
  }

  try {
    logger?.debug?.(`[read-cos] read: "${normalizedPath}"`);
    const content = await reader.read(normalizedPath);
    logger?.debug?.(`[read-cos] ✅ "${normalizedPath}" (${content.length} chars)`);
    return { content: [{ type: "text" as const, text: content }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.warn(`[read-cos] Failed to read "${normalizedPath}": ${msg}`);
    return { content: [{ type: "text" as const, text: `Failed to read file: ${msg}` }] };
  }
}
