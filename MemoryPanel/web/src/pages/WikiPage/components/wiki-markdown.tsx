/** Wiki 专用 Markdown 渲染与 remark 插件：标题稳定锚点 + [[wikilink|label]] 解析。 */
import { useMemo } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { mdComponents } from '@/components/asset/AssetMarkdown';
import type { WikiPage } from '@/lib/api/knowledge-api';
import {
  WIKILINK_PROTOCOL,
  resolveWikiLink,
  slugifyHeading,
  wikiHref,
} from './wiki-navigation';

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown> };
};

export function remarkWikiLinks(): (tree: unknown) => void {
  return (rawTree: unknown) => {
    const tree = rawTree as MdNode;
    const used = new Map<string, number>();
    const textOf = (node: MdNode): string =>
      node.value ?? node.children?.map(textOf).join('') ?? '';

    const visit = (node: MdNode) => {
      if (
        node.type === 'code' ||
        node.type === 'inlineCode' ||
        node.type === 'link' ||
        node.type === 'linkReference'
      ) {
        return;
      }
      if (!node.children) return;
      node.children = node.children.flatMap((child): MdNode[] => {
        if (child.type !== 'text') {
          visit(child);
          return [child];
        }
        const value = child.value ?? '';
        const out: MdNode[] = [];
        const pattern = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
        let last = 0;
        for (const match of value.matchAll(pattern)) {
          const target = match[1].trim();
          if (!target) continue;
          const index = match.index ?? 0;
          if (index > last) out.push({ type: 'text', value: value.slice(last, index) });
          out.push({
            type: 'link',
            url: `${WIKILINK_PROTOCOL}${target}`,
            children: [{ type: 'text', value: (match[2] || target).trim() }],
          });
          last = index + match[0].length;
        }
        if (last === 0) return [child];
        if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
        return out;
      });
      // Compute slugs after expanding children so nested wikilinks use their visible aliases.
      if (node.type === 'heading') {
        const slug = slugifyHeading(textOf(node));
        if (slug) {
          let id = slug;
          let suffix = used.get(slug) ?? 0;
          while (used.has(id)) id = `${slug}-${++suffix}`;
          used.set(slug, suffix);
          used.set(id, 0);
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id } };
        }
      }
    };

    visit(tree);
  };
}

const wikiUrlTransform: Options['urlTransform'] = (url) => {
  if (url.startsWith(WIKILINK_PROTOCOL)) return url;
  return defaultUrlTransform(url);
};

export function WikiMarkdown({
  content,
  wikiId,
  currentPageRef,
  pages,
  onNavigate,
  onMissing,
}: {
  content: string;
  wikiId: string;
  currentPageRef: string;
  pages: readonly WikiPage[];
  onNavigate: (page: WikiPage, fragment?: string) => void;
  onMissing?: (ref: string, fragment?: string) => void;
}) {
  const { t } = useTranslation();

  const components = useMemo<Components>(
    () => ({
      a: ({ children, href, ...props }) => {
        const resolved = href ? resolveWikiLink(href, currentPageRef, pages) : null;
        if (!resolved) {
          return (
            <a
              className="text-primary underline underline-offset-2 hover:text-primary/80"
              href={href}
              {...props}
            >
              {children}
            </a>
          );
        }
        const destination = wikiHref(wikiId, resolved.ref, resolved.fragment);
        return (
          <a
            className="text-primary underline underline-offset-2 hover:text-primary/80"
            href={destination}
            title={
              !resolved.page ? t('wiki.detail.pages.missing', { ref: resolved.ref }) : undefined
            }
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              event.preventDefault();
              if (resolved.page) onNavigate(resolved.page, resolved.fragment);
              else onMissing?.(resolved.ref, resolved.fragment);
            }}
            {...props}
          >
            {children}
          </a>
        );
      },
    }),
    [wikiId, currentPageRef, pages, onNavigate, onMissing, t],
  );

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkWikiLinks]}
      components={{ ...mdComponents, ...components }}
      urlTransform={wikiUrlTransform}
    >
      {content}
    </ReactMarkdown>
  );
}
