import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PageFrameActiveContext } from '@/lib/page-active';
import { INGEST_POLL_INTERVAL_MS } from '../../utils/ingest-poll-policy';
import { useWikiSources } from '../useWikiSources';

const wiki = vi.hoisted(() => ({ teamAssets: vi.fn(), get: vi.fn(), rename: vi.fn() }));
vi.mock('@/lib/api/knowledge-api', () => ({
  knowledgeApi: { wiki },
  wikiProgressPercent: () => 0,
  wikiStageLabel: () => '',
}));
vi.mock('@/services', () => ({
  useTeams: () => ({ activeTeamId: 'team-1' }),
  useAgents: () => ({ agents: [] }),
}));
vi.mock('@/components/LoginGate', () => ({ readAuth: () => ({ user_id: 'owner' }) }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { success: vi.fn(), error: vi.fn() } } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  vi.useRealTimers();
});

it('resumes polling the same Wiki on activation and keeps a rename made during the poll', async () => {
  const item = { wiki_id: 'wiki-1', name: 'Original', status: 'processing', page_count: 1 };
  wiki.teamAssets.mockResolvedValue([item]);
  wiki.rename.mockResolvedValue({ ...item, name: 'Saved' });
  let finishPoll!: () => void;
  wiki.get.mockReturnValueOnce(
    new Promise((resolve) => {
      finishPoll = () => resolve({ ...item, page_count: 2 });
    }),
  );

  let active = false;
  const { result, rerender } = renderHook(useWikiSources, {
    wrapper: ({ children }) => (
      <PageFrameActiveContext.Provider value={active}>{children}</PageFrameActiveContext.Provider>
    ),
  });
  await waitFor(() => expect(result.current.sources).toEqual([item]));
  expect(wiki.get).not.toHaveBeenCalled();

  vi.useFakeTimers();
  active = true;
  rerender();
  expect(wiki.get).toHaveBeenCalledWith(item.wiki_id);
  act(() => {
    result.current.setRenameTarget(item);
    result.current.setRenameName('Saved');
  });
  await act(() => result.current.handleRename());
  await act(async () => finishPoll());
  expect(result.current.sources[0]).toMatchObject({ name: 'Saved', page_count: 2 });

  // A request started after the rename can accept a newer server-side name.
  wiki.get.mockResolvedValueOnce({ ...item, name: 'Newer', page_count: 3 });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(INGEST_POLL_INTERVAL_MS);
  });
  expect(result.current.sources[0]).toMatchObject({ name: 'Newer', page_count: 3 });

  active = false;
  rerender();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(INGEST_POLL_INTERVAL_MS);
  });
  expect(wiki.get).toHaveBeenCalledTimes(2);
});
