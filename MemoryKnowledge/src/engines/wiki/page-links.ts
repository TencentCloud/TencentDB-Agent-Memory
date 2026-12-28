import { basename } from "node:path";
import { slugify } from "./ingest-v2/slug.js";

export const HIDDEN_TYPES = new Set(["query"]);

function extractFrontmatter(content: string): { title: string; type: string; sources: string[]; description: string } {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  const fm = fmMatch ? fmMatch[1] : "";
  const titleMatch = fm.match(/^title:\s*["']?(.+?)["']?\s*$/m);
  const typeMatch = fm.match(/^type:\s*["']?(.+?)["']?\s*$/m);
  const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  const sources: string[] = [];
  const sourcesBlockMatch = fm.match(/^sources:\s*\n((?:\s+-\s+.+\n?)*)/m);
  if (sourcesBlockMatch) {
    for (const line of sourcesBlockMatch[1].split("\n")) {
      const itemMatch = line.match(/^\s+-\s+["']?(.+?)["']?\s*$/);
      if (itemMatch) sources.push(itemMatch[1]);
    }
  } else {
    const inlineMatch = fm.match(/^sources:\s*\[([^\]]*)\]/m);
    if (inlineMatch) {
      for (const item of inlineMatch[1].split(",")) {
        const trimmed = item.trim().replace(/^["']|["']$/g, "");
        if (trimmed) sources.push(trimmed);
      }
    }
  }
  let title = titleMatch ? titleMatch[1].trim() : "";
  if (!title) {
    const headingMatch = content.match(/^#\s+(.+)$/m);
    title = headingMatch ? headingMatch[1].trim() : "";
  }
  return {
    title,
    type: typeMatch ? typeMatch[1].trim().toLowerCase() : "other",
    sources,
    description: descMatch ? descMatch[1].trim() : "",
  };
}

/** Read the same page ID and display title for indexing and deletion. */
export function readWikiPageMetadata(ref: string, content: string) {
  const fm = extractFrontmatter(content);
  const id = ref.replace(/\.md$/, "").replace(/\\/g, "/");
  return { ...fm, id, title: fm.title || basename(ref, ".md").replace(/-/g, " ") };
}

/**
 * Resolve Wiki links against a snapshot of pages. Explicit page IDs (including
 * the optional .md suffix) take precedence over basename and title aliases.
 * Keep the first alias match in scan order, as the graph has always done.
 */
export function createWikiLinkResolver(pages: Iterable<{ id: string; title: string }>): (raw: string) => string | null {
  const ids = new Set<string>();
  const casefoldedIds = new Map<string, string>();
  const basenames = new Map<string, string>();
  const titles = new Map<string, string>();
  const remember = (index: Map<string, string>, key: string, id: string) => {
    if (key && !index.has(key)) index.set(key, id);
  };

  for (const { id, title } of pages) {
    ids.add(id);
    remember(casefoldedIds, id.toLowerCase(), id);
    remember(basenames, slugify(id.split("/").pop() ?? id), id);
    remember(titles, slugify(title), id);
  }

  return (raw) => {
    if (ids.has(raw)) return raw;
    const ref = raw.replace(/\.md$/i, "");
    if (ids.has(ref)) return ref;
    const exact = casefoldedIds.get(ref.toLowerCase());
    if (exact) return exact;
    const target = slugify(ref);
    if (!target) return null;
    return basenames.get(target) ?? titles.get(target) ?? null;
  };
}
