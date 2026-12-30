import type { WikiPage } from '@/lib/api/knowledge-api';

export type WikiTreeNode =
  | { kind: 'folder'; name: string; path: string; children: WikiTreeNode[] }
  | { kind: 'page'; page: WikiPage; ref: string };

/** remarkWikiLinks 用于区分 [[wikilink]] 与普通 Markdown 链接的内部协议前缀。 */
export const WIKILINK_PROTOCOL = 'wikilink:';

/** 标题锚点统一 slug 规则，Markdown 渲染与锚点滚动共用。 */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

/** 标准化页面路径引用，不改变后端存储结构。 */
export function canonicalWikiRef(value: string): string {
  let ref = value.trim().replaceAll('\\', '/');
  ref = ref.split(/[?#]/, 1)[0];
  const parts = ref.split('/').filter((part) => part !== '' && part !== '.');
  if (parts[0] === 'wiki') parts.shift();
  ref = parts.join('/');
  if (ref.toLowerCase().endsWith('.md')) ref = ref.slice(0, -3);
  return ref;
}

export function pageRef(page: WikiPage): string {
  return canonicalWikiRef(page.path);
}

export function pageKey(page: WikiPage): string {
  return (page as { id?: string }).id || page.path;
}

export function ancestorRefs(ref: string, includeSelf = false): string[] {
  const parts = canonicalWikiRef(ref).split('/').filter(Boolean);
  const limit = includeSelf ? parts.length : Math.max(0, parts.length - 1);
  return parts.slice(0, limit).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** 根据规范化路径构造虚拟目录树；保留页面独立身份，不把同名页面合并进目录节点。 */
export function buildWikiTree(pages: readonly WikiPage[]): WikiTreeNode[] {
  type Branch = { folders: Map<string, Branch>; pages: Array<{ page: WikiPage; ref: string }> };
  const root: Branch = { folders: new Map(), pages: [] };

  for (const page of pages) {
    const ref = pageRef(page);
    if (!ref) continue;
    const parts = ref.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let branch = root;
    for (const folder of parts.slice(0, -1)) {
      let child = branch.folders.get(folder);
      if (!child) {
        child = { folders: new Map(), pages: [] };
        branch.folders.set(folder, child);
      }
      branch = child;
    }
    branch.pages.push({ page, ref });
  }

  const render = (branch: Branch, parent = ''): WikiTreeNode[] => {
    const folders = [...branch.folders.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, child]) => {
        const path = parent ? `${parent}/${name}` : name;
        return { kind: 'folder' as const, name, path, children: render(child, path) };
      });
    const pageNodes = [...branch.pages]
      .sort((a, b) => a.page.title.localeCompare(b.page.title) || a.ref.localeCompare(b.ref))
      .map(({ page, ref }) => ({ kind: 'page' as const, page, ref }));
    return [...folders, ...pageNodes];
  };

  return render(root);
}

function isExternalHref(href: string): boolean {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href);
}

/** 查找唯一匹配的标题（忽略大小写）；重名返回 undefined，不静默猜第一条。 */
function findUniquePageByTitle(title: string, pages: readonly WikiPage[]): WikiPage | undefined {
  const normalized = title.trim().toLowerCase();
  if (!normalized) return undefined;
  let match: WikiPage | undefined;
  for (const page of pages) {
    if (page.title.trim().toLowerCase() !== normalized) continue;
    if (match) return undefined;
    match = page;
  }
  return match;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 解析站内链接（含同页 #fragment、显式相对路径、根路径，以及 [[wikilink]]）。
 * 普通 Markdown 链接不做 basename 猜测；[[wikilink]] 路径未命中时仅按唯一标题匹配（与后端 ingest-v2 约定一致）。
 */
export function resolveWikiLink(
  href: string,
  currentRef: string,
  pages: readonly WikiPage[],
): { ref: string; fragment?: string; page?: WikiPage } | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  const isWikiLink = trimmed.startsWith(WIKILINK_PROTOCOL);
  const raw = isWikiLink ? trimmed.slice(WIKILINK_PROTOCOL.length).trim() : trimmed;
  if (!raw) return null;

  if (!isWikiLink && isExternalHref(raw)) return null;

  const hashAt = raw.indexOf('#');
  const fragment = hashAt >= 0 ? raw.slice(hashAt) : undefined;
  const withoutFragment = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  // Wiki routes identify pages by path and fragment only, so discard the query.
  const pathPart = withoutFragment.split('?', 1)[0];

  if (!pathPart) {
    const current = canonicalWikiRef(currentRef);
    if (!current) return null;
    return {
      ref: current,
      fragment,
      page: pages.find((item) => pageRef(item) === current),
    };
  }

  let candidate: string;
  if (pathPart.startsWith('./') || pathPart.startsWith('../')) {
    const base = canonicalWikiRef(currentRef).split('/').slice(0, -1);
    for (const encodedPart of pathPart.split('/')) {
      let part: string;
      try {
        part = decodeURIComponent(encodedPart);
      } catch {
        return null;
      }
      if (!part || part === '.') continue;
      if (part === '..') {
        if (base.length === 0) return null;
        base.pop();
      } else {
        base.push(part);
      }
    }
    candidate = base.join('/');
  } else if (isWikiLink) {
    // react-markdown/normalizeUri 会对中文与空格做百分号编码；按路径段安全解码并保留合法的原始 % 文本。
    candidate = pathPart.replace(/^\/+/, '').split('/').map(safeDecodeURIComponent).join('/');
  } else {
    try {
      candidate = decodeURIComponent(pathPart.replace(/^\/+/, ''));
    } catch {
      return null;
    }
  }

  const ref = canonicalWikiRef(candidate);
  if (!ref || ref.split('/').includes('..')) return null;
  const byPath = pages.find((item) => pageRef(item) === ref);
  if (byPath) return { ref, fragment, page: byPath };

  if (isWikiLink && !candidate.includes('/')) {
    const byTitle = findUniquePageByTitle(candidate, pages);
    if (byTitle) return { ref: pageRef(byTitle), fragment, page: byTitle };
  }

  return { ref, fragment, page: undefined };
}

export function wikiHref(wikiId: string, ref: string, fragment?: string): string {
  const params = new URLSearchParams({ wiki: wikiId, page: ref });
  const hash = fragment && fragment.startsWith('#') ? fragment : fragment ? `#${fragment}` : '';
  return `#/wiki?${params.toString()}${hash}`;
}
