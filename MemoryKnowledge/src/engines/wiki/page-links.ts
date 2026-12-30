import { readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseFrontmatter } from "./ingest-v2/frontmatter.js";
import { slugify } from "./ingest-v2/slug.js";

export const HIDDEN_TYPES = new Set(["query"]);
const MD_SUFFIX = /\.md$/i;

/** Wiki IDs omit the Markdown extension, regardless of its case. */
export function wikiPageId(ref: string): string {
  return ref.replace(MD_SUFFIX, "").replace(/\\/g, "/");
}

/** The graph and page/rm must take the same snapshot of addressable Markdown pages. */
export function collectWikiPagePaths(root: string, { skipUnreadable = false } = {}): string[] {
  const paths = new Map<string, string>();
  const visit = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (error) {
      if (!skipUnreadable) throw error;
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      let isDirectory: boolean;
      try {
        isDirectory = statSync(path).isDirectory();
      } catch (error) {
        if (!skipUnreadable) throw error;
        continue;
      }
      if (isDirectory) {
        if (entry !== "media") visit(path);
      } else if (MD_SUFFIX.test(entry)) {
        // Linux can contain alpha.md and alpha.MD. There is one logical page ID:
        // preserve the existing lowercase page, otherwise use a stable spelling.
        const stem = path.slice(0, -3);
        const prior = paths.get(stem);
        if (!prior || entry.endsWith(".md") || (!prior.endsWith(".md") && path < prior)) paths.set(stem, path);
      }
    }
  };
  visit(root);
  return [...paths.values()];
}

/** Parse YAML just as the ingestion path does; fall back to a heading, then the filename. */
export function readWikiPageMetadata(ref: string, content: string) {
  const { frontmatter: fm, body, hasFrontmatter } = parseFrontmatter(content);
  // A syntax error elsewhere in the block must not make a previously hidden query visible.
  const malformedType = !hasFrontmatter && body !== content
    ? content.slice(0, content.length - body.length).match(/^type:[ \t]*["']?([^\r\n"']+?)["']?[ \t]*\r?$/m)?.[1]
    : undefined;
  const id = wikiPageId(ref);
  const title = typeof fm.title === "string" ? fm.title.trim() : "";
  return {
    id,
    title: title || body.match(/^#[ \t]+(.+)$/m)?.[1].trim() || basename(id).replace(/-/g, " "),
    type: (malformedType ?? fm.type).trim().toLowerCase(),
    description: typeof fm.description === "string" ? fm.description.trim() : "",
    sources: Array.isArray(fm.sources) ? fm.sources.filter((v): v is string => typeof v === "string") : [],
  };
}

/**
 * Resolve Wiki links against a snapshot of pages. Explicit page IDs (including
 * the optional .md suffix) take precedence over basename and title aliases.
 * Ambiguous aliases choose the smallest page ID in code-unit order on every filesystem.
 */
export function createWikiLinkResolver(pages: Iterable<{ id: string; title: string }>): (raw: string) => string | null {
  const ids = new Set<string>();
  const casefoldedIds = new Map<string, string>();
  const basenames = new Map<string, string>();
  const titles = new Map<string, string>();
  const remember = (index: Map<string, string>, key: string, id: string) => {
    const prior = index.get(key);
    if (key && (prior === undefined || id < prior)) index.set(key, id);
  };

  for (const { id, title } of pages) {
    ids.add(id);
    remember(casefoldedIds, id.toLowerCase(), id);
    remember(basenames, slugify(id.split("/").pop() ?? id), id);
    remember(titles, slugify(title), id);
  }

  return (raw) => {
    if (ids.has(raw)) return raw;
    const ref = raw.replace(MD_SUFFIX, "");
    if (ids.has(ref)) return ref;
    const exact = casefoldedIds.get(ref.toLowerCase());
    if (exact) return exact;
    const target = slugify(ref);
    if (!target) return null;
    return basenames.get(target) ?? titles.get(target) ?? null;
  };
}
