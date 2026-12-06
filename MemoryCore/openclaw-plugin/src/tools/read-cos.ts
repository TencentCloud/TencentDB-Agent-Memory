/**
 * tdai_read_file tool — reads L2/L3 profile files (`persona.md`,
 * `scene_blocks/*.md`) through the isolated v3 `MemoryClient` so the read scope
 * (`teamId` / `agentId` / `userId`) matches `/core/read` and `/scenario/ls`
 * across COS, RowFS, and local storage, falling back to `MemoryFileReader`
 * for any non-profile object storage keys.
 */

import type { MemoryClient, MemoryFileReader } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

interface Logger {
  debug?: (msg: string) => void;
  warn: (msg: string) => void;
}

const SCENE_BLOCKS_PREFIX = "scene_blocks/";
const NON_SCENARIO_ROOTS = [".metadata/", ".backup/", "conversations/", "records/"];

function resolveScenarioRelativePath(trimmedPath: string): string | null {
  if (trimmedPath.startsWith(SCENE_BLOCKS_PREFIX)) {
    const rel = trimmedPath.slice(SCENE_BLOCKS_PREFIX.length);
    return rel && !rel.endsWith("/") ? rel : null;
  }
  if (
    trimmedPath !== "persona.md" &&
    trimmedPath.endsWith(".md") &&
    !trimmedPath.startsWith(".") &&
    !NON_SCENARIO_ROOTS.some((prefix) => trimmedPath.startsWith(prefix))
  ) {
    return trimmedPath;
  }
  return null;
}

export async function handleReadCos(
  reader: MemoryFileReader,
  params: { path: string },
  logger?: Logger,
  client?: Pick<MemoryClient, "readScenario" | "readCore">,
) {
  const rawPath = params.path ?? "";
  const trimmed = rawPath.trim();

  if (!trimmed) {
    return { content: [{ type: "text" as const, text: "Path cannot be empty." }] };
  }

  // Security: reject path traversal and directory keys
  if (trimmed.includes("..") || trimmed.startsWith("/") || trimmed.endsWith("/")) {
    return { content: [{ type: "text" as const, text: `Invalid path: "${rawPath}"` }] };
  }

  try {
    logger?.debug?.(`[read-cos] read: "${trimmed}"`);

    if (client) {
      if (trimmed === "persona.md") {
        const core = await client.readCore();
        if (core.content == null) {
          return { content: [{ type: "text" as const, text: `File not found: "${trimmed}"` }] };
        }
        logger?.debug?.(`[read-cos] ✅ "${trimmed}" via client.readCore (${core.content.length} chars)`);
        return { content: [{ type: "text" as const, text: core.content }] };
      }

      const scenarioPath = resolveScenarioRelativePath(trimmed);
      if (scenarioPath) {
        const scenario = await client.readScenario({ path: scenarioPath });
        if (scenario.content == null) {
          return { content: [{ type: "text" as const, text: `File not found: "${trimmed}"` }] };
        }
        logger?.debug?.(`[read-cos] ✅ "${trimmed}" via client.readScenario (${scenario.content.length} chars)`);
        return { content: [{ type: "text" as const, text: scenario.content }] };
      }
    }

    const content = await reader.read(trimmed);
    logger?.debug?.(`[read-cos] ✅ "${trimmed}" (${content.length} chars)`);
    return { content: [{ type: "text" as const, text: content }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger?.warn(`[read-cos] Failed to read "${trimmed}": ${msg}`);
    return { content: [{ type: "text" as const, text: `Failed to read file: ${msg}` }] };
  }
}
