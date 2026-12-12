/**
 * Scene Index: maintains a JSON index of all scene blocks for quick lookup.
 */

import { parseSceneBlock } from "./scene-format.js";
import { capSceneSummary } from "../profile/profile-length.js";
import type { StorageAdapter } from "../storage/adapter.js";
import { StoragePaths } from "../storage/types.js";
import type { ListEntry } from "../storage/types.js";

export interface SceneIndexEntry {
  filename: string;
  summary: string;
  heat: number;
  created: string;
  updated: string;
}

/**
 * 行视图后端的场景索引派生能力（P2-D2）：rowfs 模式下索引从 L2 行实时
 * 投影，`.metadata/scene_index.json` 不读不写。结构化鸭子类型，避免
 * scene ↔ storage 模块环依赖。
 */
interface SceneIndexDerivable {
  deriveSceneIndex(): Promise<SceneIndexEntry[]>;
}

function asSceneIndexDerivable(storage: StorageAdapter | undefined): SceneIndexDerivable | null {
  const backend = storage?.getBackend() as unknown as Partial<SceneIndexDerivable> | undefined;
  return backend && typeof backend.deriveSceneIndex === "function" ? backend as SceneIndexDerivable : null;
}

// ── fs fallback helpers (used when no StorageAdapter is provided) ──

async function fsReadFile(absPath: string): Promise<string | null> {
  const fs = await import("node:fs/promises");
  try {
    return await fs.default.readFile(absPath, "utf-8");
  } catch { return null; }
}

async function fsWriteFile(absPath: string, content: string): Promise<void> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  await fs.default.mkdir(path.default.dirname(absPath), { recursive: true });
  await fs.default.writeFile(absPath, content, "utf-8");
}

async function fsListRelativeFiles(
  rootDir: string,
  suffix: string,
  throwOnError: boolean,
): Promise<string[]> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const out: string[] = [];

  async function walk(absDir: string, relPrefix: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.default.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && relPrefix === "") {
        return;
      }
      if (throwOnError) throw err;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.default.join(absDir, entry.name), nextRel);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        out.push(nextRel);
      }
    }
  }

  await walk(rootDir, "");
  return out;
}

/**
 * Recursively enumerate relative `.md` scene paths (e.g. `q1.md`, `work/q1.md`)
 * under `scene_blocks/` across both `StorageAdapter` and local filesystem modes.
 */
export async function listSceneFiles(
  dataDir: string,
  storage?: StorageAdapter,
  opts?: { throwOnError?: boolean; pageSize?: number },
): Promise<string[]> {
  const throwOnError = opts?.throwOnError ?? false;
  const pageSize = opts?.pageSize ?? 1_000;
  if (storage) {
    try {
      const backend = storage.getBackend();
      const out: string[] = [];
      const seen = new Set<string>();

      const collect = (entries: readonly ListEntry[]): void => {
        for (const e of entries) {
          if (e.isDirectory || !e.key.endsWith(".md")) continue;
          const rel = e.key.startsWith(StoragePaths.sceneBlocksDir)
            ? e.key.slice(StoragePaths.sceneBlocksDir.length)
            : e.key;
          if (rel && !seen.has(rel)) {
            seen.add(rel);
            out.push(rel);
          }
        }
      };

      // Single-pass fast path: a local backend cannot resume a listing, so
      // every marker page re-walks the whole directory (O(pages x N) stat
      // calls). Ask for the full set once when the backend offers it; a
      // routing wrapper answers `null` for a namespace that can only page.
      if (typeof backend.listAllObjects === "function") {
        const all = await backend.listAllObjects(StoragePaths.sceneBlocksDir, { recursive: true });
        if (all) {
          collect(all);
          return out;
        }
      }

      const markers = new Set<string>();
      let marker: string | undefined;
      while (true) {
        const res = await backend.listObjects(StoragePaths.sceneBlocksDir, {
          recursive: true,
          maxKeys: pageSize,
          ...(marker ? { marker } : {}),
        });
        collect(res.entries);
        if (!res.nextMarker) break;
        if (markers.has(res.nextMarker)) throw new Error("Scene listing returned a repeated marker");
        markers.add(res.nextMarker);
        marker = res.nextMarker;
      }
      return out;
    } catch (err) {
      if (throwOnError) throw err;
      return [];
    }
  }
  const path = await import("node:path");
  return fsListRelativeFiles(path.default.join(dataDir, "scene_blocks"), ".md", throwOnError);
}

/**
 * Read the scene index from disk.
 *
 * The index is written exclusively by syncSceneIndex() (engineering side).
 * The LLM is sandboxed to scene_blocks/ and cannot access this file.
 */
export async function readSceneIndex(dataDir: string, storage?: StorageAdapter): Promise<SceneIndexEntry[]> {
  // P2-D2: rowfs 模式索引实时派生自 L2 行，不读 sidecar 文件。
  const derivable = asSceneIndexDerivable(storage);
  if (derivable) return derivable.deriveSceneIndex();
  try {
    let raw: string | null;
    if (storage) {
      raw = await storage.readFile(StoragePaths.sceneIndex);
    } else {
      const path = await import("node:path");
      raw = await fsReadFile(path.default.join(dataDir, ".metadata", "scene_index.json"));
    }
    if (!raw) return [];

    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed)) return [];

    const entries: SceneIndexEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;

      const filename = typeof item.filename === "string" ? item.filename : "";
      if (!filename) continue;

      entries.push({
        filename,
        summary: typeof item.summary === "string" ? capSceneSummary(item.summary) : "",
        heat: typeof item.heat === "number" ? item.heat : 0,
        created: typeof item.created === "string" ? item.created : "",
        updated: typeof item.updated === "string" ? item.updated : "",
      });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Write the scene index to disk.
 */
export async function writeSceneIndex(
  dataDir: string,
  entries: SceneIndexEntry[],
  storage?: StorageAdapter,
): Promise<void> {
  const content = JSON.stringify(entries, null, 2);
  if (storage) {
    await storage.writeFile(StoragePaths.sceneIndex, content);
  } else {
    const path = await import("node:path");
    await fsWriteFile(path.default.join(dataDir, ".metadata", "scene_index.json"), content);
  }
}

/**
 * Rebuild scene index by scanning all .md files in the scene_blocks directory.
 */
export async function syncSceneIndex(dataDir: string, storage?: StorageAdapter): Promise<SceneIndexEntry[]> {
  // P2-D2: rowfs 模式索引实时派生，不落盘（scene_index.json 退役）。
  const derivable = asSceneIndexDerivable(storage);
  if (derivable) return derivable.deriveSceneIndex();
  const files = await listSceneFiles(dataDir, storage, { throwOnError: true });

  const entries: SceneIndexEntry[] = [];
  for (const file of files) {
    try {
      let raw: string | null;
      if (storage) {
        raw = await storage.readFile(`${StoragePaths.sceneBlocksDir}${file}`);
      } else {
        const path = await import("node:path");
        raw = await fsReadFile(path.default.join(dataDir, "scene_blocks", file));
      }
      if (!raw) continue;
      const block = parseSceneBlock(raw, file);
      entries.push({
        filename: file,
        summary: capSceneSummary(block.meta.summary),
        heat: block.meta.heat,
        created: block.meta.created,
        updated: block.meta.updated,
      });
    } catch {
      continue;
    }
  }

  await writeSceneIndex(dataDir, entries, storage);
  return entries;
}
