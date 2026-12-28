/**
 * cascade.ts — 删除级联（raw/rm 与 page/rm 的下游清理）。
 *
 * 行为契约见 PRD §3.7-3 与 wiki-service.ts 的调用签名。
 *
 *  - deleteSourceFiles：删 raw 源文件，并按各 page 的 frontmatter `sources` 级联——
 *      独占该源的 page → 删除；共享的 page → 重写去掉该源。
 *  - cascadeDeleteWikiPagesWithRefs：删 wiki page 文件，并清理其它 page 正文中
 *      指向已删页的 [[wikilink]]（悬空链接）。
 */

import { readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, basename, relative, resolve } from "node:path";
import { parseFrontmatter, buildPage } from "./frontmatter.js";
import { createWikiLinkResolver, HIDDEN_TYPES, readWikiPageMetadata } from "../page-links.js";

export interface DeleteSourceFilesResult {
  /** 被级联删除的 wiki page 绝对路径。 */
  deletedWikiPaths: string[];
  /** 被重写（去掉某源）的 wiki page 数量。 */
  rewrittenSourcePages: number;
}

export interface DeleteSourceFilesOptions {
  /** 仅用于日志标记，便于审计。 */
  logReason?: string;
}

/** 递归收集 wiki/ 下所有 .md 页的绝对路径（跳过 media 目录）。 */
function collectWikiPages(wikiDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (entry !== "media") walk(full);
      } else if (entry.endsWith(".md")) {
        out.push(full);
      }
    }
  };
  if (existsSync(wikiDir)) walk(wikiDir);
  return out;
}

/** 结构性文件不参与级联删除/重写。 */
function isStructural(relFromWiki: string): boolean {
  return relFromWiki === "index.md" || relFromWiki === "schema.md" || relFromWiki === "purpose.md";
}

/**
 * 删除 raw 源文件并级联清理引用它们的 wiki page。
 *
 * @param projectPath wiki 项目根
 * @param sourceFullPaths 要删除的 raw 源文件绝对路径列表
 */
export async function deleteSourceFiles(
  projectPath: string,
  sourceFullPaths: string[],
  _opts: DeleteSourceFilesOptions = {},
): Promise<DeleteSourceFilesResult> {
  // 待删源的文件名集合（page 的 sources 里记的是文件名）。
  const deletedNames = new Set<string>();
  for (const p of sourceFullPaths) {
    deletedNames.add(basename(p));
    try {
      if (existsSync(p)) rmSync(p, { force: true });
    } catch {
      /* 删除失败忽略：可能已被删 */
    }
  }

  const wikiDir = join(projectPath, "wiki");
  const deletedWikiPaths: string[] = [];
  let rewrittenSourcePages = 0;

  for (const pagePath of collectWikiPages(wikiDir)) {
    const relFromWiki = relative(wikiDir, pagePath).replace(/\\/g, "/");
    if (isStructural(relFromWiki)) continue;

    let content: string;
    try {
      content = readFileSync(pagePath, "utf-8");
    } catch {
      continue;
    }
    const parsed = parseFrontmatter(content);
    const sources = Array.isArray(parsed.frontmatter.sources)
      ? parsed.frontmatter.sources.filter((x): x is string => typeof x === "string")
      : [];
    if (sources.length === 0) continue;

    const remaining = sources.filter((s) => !deletedNames.has(s));
    if (remaining.length === sources.length) continue; // 本页不引用被删源

    if (remaining.length === 0) {
      // 独占被删源 → 删页
      try {
        rmSync(pagePath, { force: true });
        deletedWikiPaths.push(pagePath);
      } catch {
        /* ignore */
      }
    } else {
      // 共享 → 重写去掉被删源
      try {
        const rewritten = buildPage({ ...parsed.frontmatter, sources: remaining }, parsed.body);
        writeFileSync(pagePath, rewritten, "utf-8");
        rewrittenSourcePages++;
      } catch {
        /* ignore */
      }
    }
  }

  return { deletedWikiPaths, rewrittenSourcePages };
}

export interface CascadeDeletePagesResult {
  /** 实际删除的 wiki page 绝对路径。 */
  deletedPaths: string[];
  /** 被重写（清理悬空 wikilink）的 page 数量。 */
  rewrittenFiles: number;
}

/**
 * 删除 wiki page 文件，并清理其它 page 正文中指向已删页的 [[wikilink]]。
 *
 * @param projectPath wiki 项目根
 * @param pageFullPaths 要删除的 wiki page 绝对路径列表
 */
export async function cascadeDeleteWikiPagesWithRefs(
  projectPath: string,
  pageFullPaths: string[],
): Promise<CascadeDeletePagesResult> {
  const wikiDir = join(projectPath, "wiki");

  // Resolve references against the pre-delete graph, not against aliases lifted
  // from deletion requests. Another page may have the same basename or title.
  const pages = collectWikiPages(wikiDir).flatMap((path) => {
    try {
      const content = readFileSync(path, "utf8");
      const { id, title, type } = readWikiPageMetadata(relative(wikiDir, path), content);
      // Keep the older deletion path's YAML title support when the graph's
      // lightweight metadata parser does not recognize that spelling.
      const declaredTitle = parseFrontmatter(content).frontmatter.title;
      const legacyTitle = typeof declaredTitle === "string" ? declaredTitle : title;
      return [{ path, id, title, type, legacyTitle }];
    } catch {
      return [];
    }
  });
  const resolveVisible = createWikiLinkResolver(pages.filter((p) => !HIDDEN_TYPES.has(p.type)));
  const resolveHidden = createWikiLinkResolver(pages.filter((p) => HIDDEN_TYPES.has(p.type)));
  const resolveLegacyTitle = createWikiLinkResolver(pages.map((p) => ({ id: p.id, title: p.legacyTitle })));

  const deletedPaths: string[] = [];
  for (const p of pageFullPaths) {
    try {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        deletedPaths.push(p);
      }
    } catch {
      /* ignore */
    }
  }

  // Only successfully removed pages may trigger cascading rewrites. Prefer
  // exact paths even on Windows (case-sensitive directories are possible).
  const pagesByPath = new Map(pages.map((page) => [resolve(page.path), page]));
  const deletedIds = new Set<string>();
  for (const path of deletedPaths) {
    const absolute = resolve(path);
    let page = pagesByPath.get(absolute);
    if (!page && process.platform === "win32") {
      const matches = pages.filter((candidate) => resolve(candidate.path).toLowerCase() === absolute.toLowerCase());
      if (matches.length === 1) page = matches[0];
    }
    if (page) deletedIds.add(page.id);
  }
  if (deletedIds.size === 0) return { deletedPaths, rewrittenFiles: 0 };

  let rewrittenFiles = 0;
  const linkRe = /\[\[([^\]]+?)\]\]/g;
  for (const { path: pagePath, id } of pages) {
    if (deletedIds.has(id)) continue;
    let content: string;
    try {
      content = readFileSync(pagePath, "utf-8");
    } catch {
      continue;
    }
    let changed = false;
    const next = content.replace(linkRe, (whole, inner: string) => {
      const target = String(inner).split("|")[0].trim();
      const targetId = resolveVisible(target) ?? resolveHidden(target) ?? resolveLegacyTitle(target);
      if (targetId !== null && deletedIds.has(targetId)) {
        changed = true;
        // 保留可读文本：有 |label 用 label，否则用原目标名。
        const parts = String(inner).split("|");
        return (parts[1] ?? parts[0]).trim();
      }
      return whole;
    });
    if (changed) {
      try {
        writeFileSync(pagePath, next, "utf-8");
        rewrittenFiles++;
      } catch {
        /* ignore */
      }
    }
  }

  return { deletedPaths, rewrittenFiles };
}
