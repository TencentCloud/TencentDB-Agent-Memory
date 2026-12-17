import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import type { WikiDetail, WikiSourceListResult } from '@/lib/api/knowledge-api';
import { ImportAndIngestModal } from '../components/import-and-ingest-modal';
import { useWikiSources } from './useWikiSources';

const api = vi.hoisted(() => ({
  wiki: {
    teamAssets: async () => [],
    importAndIngest: vi.fn(async () => ({ ok: true, ingest_skipped: true })),
  },
  source: {
    wikiList: vi.fn(),
    wikiImport: vi.fn(async () => ({ imported: 1, failed: [], skippedDirs: 0, warnings: [] })),
    wikiProviders: async () => [],
    credentialStatus: async () => ({ provider_id: 'iwiki' }),
  },
}));

vi.mock('@/lib/api/knowledge-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/knowledge-api')>()),
  knowledgeApi: api,
}));
vi.mock('@/services', () => {
  const agents: never[] = [];
  return { useTeams: () => ({ activeTeamId: 'team' }), useAgents: () => ({ agents }) };
});
vi.mock('@/components/LoginGate', () => ({ readAuth: () => null }));
vi.mock('@/lib/page-active', () => ({ usePageActive: () => false }));

const url = 'https://wiki.example/A';
const listing = (id: string): WikiSourceListResult => ({
  root: { rootType: 'doc', rootId: id, displayName: id },
  pages: [{ externalId: id, title: id, path: id }],
  importable: 1,
});

async function setup() {
  const { result } = renderHook(useWikiSources);
  await act(async () => {
    result.current.setFormSourceType('iwiki');
    result.current.setFormSourceUrl(url);
    result.current.setCrawlMode('links');
  });
  return result;
}

it('discards selections when the source, provider or traversal changes', async () => {
  const state = await setup();
  for (const change of [
    () => state.current.setFormSourceUrl('https://wiki.example/B'),
    () => state.current.setCrawlMode('tree'),
    () => state.current.setFormSourceType('other'),
  ]) {
    api.source.wikiList.mockResolvedValueOnce(listing('A'));
    await act(() => state.current.fetchWikiTree('wiki'));
    expect(state.current.selectedPageIds).toEqual(['A']);
    act(change);
    expect(state.current.treeResult).toBeNull();
    expect(state.current.selectedPageIds).toEqual([]);
  }
});

it('ignores an older response even when a newer preview has already loaded', async () => {
  const state = await setup();
  let resolve!: (value: WikiSourceListResult) => void;
  const delayed = new Promise<WikiSourceListResult>((done) => {
    resolve = done;
  });
  api.source.wikiList.mockReturnValueOnce(delayed);
  let first!: Promise<void>;
  act(() => {
    first = state.current.fetchWikiTree('wiki');
  });
  act(() => state.current.setFormSourceUrl('https://wiki.example/B'));
  expect.soft(state.current.fetchingTree).toBe(false);
  api.source.wikiList.mockResolvedValueOnce(listing('B'));
  await act(() => state.current.fetchWikiTree('wiki'));
  await act(async () => {
    resolve(listing('A'));
    await first;
  });
  expect(state.current.selectedPageIds).toEqual(['B']);

  await act(() => state.current.importWikiPages('wiki'));
  expect(api.source.wikiImport).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceUrl: 'https://wiki.example/B',
      pageIds: ['B'],
      crawl: { mode: 'links', maxDepth: 1 },
    }),
  );
});

it('automatically lists the saved Wiki URL instead of the previous form value', async () => {
  const state = await setup();
  const wiki = { wiki_id: 'wiki', source_type: 'iwiki', source_url: 'https://wiki.example/B' };
  api.source.wikiList.mockResolvedValueOnce(listing('B'));
  await act(() => state.current.openAddDocExternal(wiki as WikiDetail));
  expect(api.source.wikiList).toHaveBeenCalledWith(
    expect.objectContaining({
      sourceUrl: wiki.source_url,
      providerId: 'iwiki',
      crawl: { mode: 'links', maxDepth: 1 },
    }),
  );
  expect(state.current.selectedPageIds).toEqual(['B']);
});

it('does not turn an unpreviewed external source into a re-ingest request', async () => {
  const state = await setup();
  api.source.wikiList.mockResolvedValueOnce(listing('A'));
  await act(() => state.current.fetchWikiTree('wiki'));
  const modal = () => (
    <ImportAndIngestModal
      visible
      sourceType="iwiki"
      submitting={false}
      external={{ ...state.current, crawlMode: 'links', onFetchTree: vi.fn() }}
      onClose={vi.fn()}
      onSubmit={(payload) => state.current.submitAddAndIngest({ wikiId: 'wiki', ...payload })}
    />
  );
  const { rerender } = render(modal());
  const button = () => screen.getByRole('button', { name: i18n.t('wiki.import.importAndIngest') });
  expect(button()).toBeEnabled();
  act(() => state.current.setFormSourceUrl('https://wiki.example/B'));
  rerender(modal());
  expect(button()).toBeDisabled();
  fireEvent.click(button());
  expect(api.wiki.importAndIngest).not.toHaveBeenCalled();

  api.source.wikiList.mockResolvedValueOnce(listing('B'));
  await act(() => state.current.fetchWikiTree('wiki'));
  rerender(modal());
  await act(async () => {
    fireEvent.click(button());
  });
  expect(api.wiki.importAndIngest).toHaveBeenCalledWith({
    wiki_id: 'wiki',
    mode: 'external',
    source_url: 'https://wiki.example/B',
    provider_id: 'iwiki',
    page_ids: ['B'],
    crawl: { mode: 'links', maxDepth: 1 },
  });
});
