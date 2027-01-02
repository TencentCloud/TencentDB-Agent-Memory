import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { WikiPage } from '@/lib/api/knowledge-api';
import { WikiMarkdown } from '@/pages/WikiPage/components/wiki-markdown';
import {
  canonicalWikiRef,
  pageRef,
  resolveWikiLink,
  wikiHref,
} from '@/pages/WikiPage/components/wiki-navigation';

const pages: WikiPage[] = [
  { path: 'wiki/index.md', title: 'Index', type: 'index' },
  { path: 'wiki/入门指南.md', title: '入门指南', type: 'guide' },
  { path: 'wiki/Getting Started.md', title: 'Getting Started', type: 'guide' },
  { path: 'wiki/guides/快速上手.md', title: '中文标题唯一', type: 'guide' },
  { path: 'wiki/foo/中文页.md', title: '中文页', type: 'guide' },
  { path: 'wiki/100%完成.md', title: '100%完成', type: 'guide' },
];

describe('WikiMarkdown wikilink 编码与导航', () => {
  it('真实 ReactMarkdown + remarkWikiLinks 渲染中文、带空格及路径+fragment wikilink 并点击导航', () => {
    const onNavigate = vi.fn();
    const onMissing = vi.fn();

    render(
      <WikiMarkdown
        content="查看 [[入门指南]]、[[Getting Started]]、[[中文标题唯一]]、[[foo/中文页#标题 一]] 与 [[100%完成]]。"
        wikiId="wiki-1"
        currentPageRef="index"
        pages={pages}
        onNavigate={onNavigate}
        onMissing={onMissing}
      />,
    );

    const zhLink = screen.getByRole('link', { name: '入门指南' });
    expect(zhLink).not.toHaveAttribute('title');
    expect(zhLink).toHaveAttribute(
      'href',
      '#/wiki?wiki=wiki-1&page=%E5%85%A5%E9%97%A8%E6%8C%87%E5%8D%97',
    );
    fireEvent.click(zhLink);
    expect(onNavigate).toHaveBeenLastCalledWith(pages[1], undefined);

    const spaceLink = screen.getByRole('link', { name: 'Getting Started' });
    expect(spaceLink).not.toHaveAttribute('title');
    expect(spaceLink).toHaveAttribute('href', '#/wiki?wiki=wiki-1&page=Getting+Started');
    fireEvent.click(spaceLink);
    expect(onNavigate).toHaveBeenLastCalledWith(pages[2], undefined);

    const titleLink = screen.getByRole('link', { name: '中文标题唯一' });
    expect(titleLink).not.toHaveAttribute('title');
    expect(titleLink).toHaveAttribute(
      'href',
      '#/wiki?wiki=wiki-1&page=guides%2F%E5%BF%AB%E9%80%9F%E4%B8%8A%E6%89%8B',
    );
    fireEvent.click(titleLink);
    expect(onNavigate).toHaveBeenLastCalledWith(pages[3], undefined);

    const nestedHashLink = screen.getByRole('link', { name: 'foo/中文页#标题 一' });
    expect(nestedHashLink).not.toHaveAttribute('title');
    expect(nestedHashLink).toHaveAttribute(
      'href',
      '#/wiki?wiki=wiki-1&page=foo%2F%E4%B8%AD%E6%96%87%E9%A1%B5#%E6%A0%87%E9%A2%98%20%E4%B8%80',
    );
    fireEvent.click(nestedHashLink);
    expect(onNavigate).toHaveBeenLastCalledWith(pages[4], '#%E6%A0%87%E9%A2%98%20%E4%B8%80');

    const percentLink = screen.getByRole('link', { name: '100%完成' });
    expect(percentLink).not.toHaveAttribute('title');
    expect(percentLink).toHaveAttribute('href', '#/wiki?wiki=wiki-1&page=100%25%E5%AE%8C%E6%88%90');
    fireEvent.click(percentLink);
    expect(onNavigate).toHaveBeenLastCalledWith(pages[5], undefined);

    expect(onMissing).not.toHaveBeenCalled();
  });

  it('缺失的中文 wikilink 不发生二次编码并触发 onMissing', () => {
    const onNavigate = vi.fn();
    const onMissing = vi.fn();

    render(
      <WikiMarkdown
        content="查看 [[未创建页面]]。"
        wikiId="wiki-1"
        currentPageRef="index"
        pages={pages}
        onNavigate={onNavigate}
        onMissing={onMissing}
      />,
    );

    const missingLink = screen.getByRole('link', { name: '未创建页面' });
    expect(missingLink).toHaveAttribute('title');
    expect(missingLink).toHaveAttribute(
      'href',
      '#/wiki?wiki=wiki-1&page=%E6%9C%AA%E5%88%9B%E5%BB%BA%E9%A1%B5%E9%9D%A2',
    );
    fireEvent.click(missingLink);
    expect(onMissing).toHaveBeenCalledWith('未创建页面', undefined);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('非法百分号编码的 wikilink 安全回退且不抛 URIError', () => {
    const malformed = resolveWikiLink('wikilink:foo/%E0%A4%A#坏%2', 'index', pages);
    expect(malformed).toEqual({
      ref: 'foo/%E0%A4%A',
      fragment: '#坏%2',
      page: undefined,
    });

    const literalPercent = resolveWikiLink('wikilink:100%完成', 'index', pages);
    expect(literalPercent).toEqual({
      ref: '100%完成',
      fragment: undefined,
      page: pages[5],
    });
  });
});

describe('Wiki 页面名中的 URL 分隔符', () => {
  const plain = { path: 'wiki/C.md', title: 'C', type: 'guide' };
  const sharp = { path: 'wiki/C#.md', title: 'C#', type: 'guide' };

  it.each([
    ['C#', 'C%23'],
    ['C?', 'C%3F'],
  ])('深链接往返与同页锚点保留完整页面名 %s', (name, encoded) => {
    const page = { path: `wiki/${name}.md`, title: name, type: 'guide' };
    const href = wikiHref('wiki-1', pageRef(page), '#examples');
    expect(href).toBe(`#/wiki?wiki=wiki-1&page=${encoded}#examples`);
    const route = new URL(href.slice(1), 'https://example.invalid');
    expect(canonicalWikiRef(route.searchParams.get('page')!)).toBe(name);
    expect(resolveWikiLink('#intro', name, [plain, page])?.page).toBe(page);
  });

  it.each([
    ['./C%23.md', 'sub/index'],
    ['sub/C%23.md', 'index'],
  ])('解析 %s 时保留子目录和页面名中的 #', (href, currentRef) => {
    const nested = { ...sharp, path: 'wiki/sub/C#.md' };
    const pages = [sharp, { ...plain, path: 'wiki/sub/C.md' }, nested];
    const resolved = resolveWikiLink(href, currentRef, pages);
    expect(resolved?.ref).toBe('sub/C#');
    expect(resolved?.page).toBe(nested);
  });

  it.each([
    ['C%23', sharp],
    ['C%3F', { path: 'wiki/C?.md', title: 'C?', type: 'guide' }],
  ])('点击 %s.md 链接时区分页面名、查询串和锚点', (encoded, page) => {
    const onNavigate = vi.fn();
    render(
      <WikiMarkdown
        content={`[Guide](${encoded}.md?view=full#examples)`}
        wikiId="wiki-1"
        currentPageRef="index"
        pages={[plain, page]}
        onNavigate={onNavigate}
      />,
    );

    const link = screen.getByRole('link', { name: 'Guide' });
    expect(link).toHaveAttribute('href', `#/wiki?wiki=wiki-1&page=${encoded}#examples`);
    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith(page, '#examples');
  });
});
