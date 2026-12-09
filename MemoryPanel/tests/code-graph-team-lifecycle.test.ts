/**
 * Exercise the real CodePage team boundary and useCodeSources lifecycle.
 * Use the web package's React and jsdom from the panel's Vitest runner.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeGraphDetail } from '../web/src/lib/api/knowledge-api';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const React = requireWeb('react');
const { act, createElement, StrictMode } = React;
const { createRoot } = requireWeb('react-dom/client');
const { JSDOM } = requireWeb('jsdom');

const { code, view, notify, agents } = vi.hoisted(() => ({
  code: {
    create: vi.fn(),
    get: vi.fn(),
    registerMeta: vi.fn(),
    teamAssets: vi.fn(),
    sync: vi.fn(),
  },
  view: { teamId: 'team-1' },
  notify: { error: vi.fn(), info: vi.fn() },
  agents: [],
}));

vi.mock('@/lib/api/knowledge-api', () => ({ knowledgeApi: { code } }));
vi.mock('@/services', () => ({
  useTeams: () => ({ activeTeamId: view.teamId, activeTeam: { team_id: view.teamId } }),
  useAgents: () => ({ agents }),
}));
vi.mock('@/components/LoginGate', () => ({ readAuth: () => ({ user_id: 'user-1' }) }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify } }));
vi.mock('@/pages/ResourcePage', () => ({ ResourcePage: ({ children }: { children: unknown }) => children }));
vi.mock('../web/src/pages/CodePage/components/CodeSourcesPanel', () => ({ default: Probe }));
vi.mock('@/lib/asset-common', () => ({ formatShortTime: () => 'just now' }));
vi.mock('@/lib/codeGraphPolling', async () => await import('../web/src/lib/codeGraphPolling'));

const translate = (key: string) => key;
vi.doMock(
  resolve(
    dirname(requireWeb.resolve('react-i18next/package.json')),
    requireWeb('react-i18next/package.json').module,
  ),
  () => ({ useTranslation: () => ({ t: translate }) }),
);

const { useCodeSources } = await import('../web/src/pages/CodePage/hooks/useCodeSources');
const { CodePage } = await import('../web/src/pages/CodePage/index');

let sourcesView: ReturnType<typeof useCodeSources>;

function Probe(team: Parameters<typeof useCodeSources>[0]) {
  sourcesView = useCodeSources(team);
  return null;
}

function detail(
  status: CodeGraphDetail['status'],
  overrides: Partial<CodeGraphDetail> = {},
): CodeGraphDetail {
  return {
    code_graph_id: 'graph-1',
    team_id: 'team-1',
    repo_name: 'repo',
    repo_url: 'https://example.com/repo.git',
    branch: 'main',
    commit_hash: null,
    service_url: null,
    summary: null,
    status,
    sync_error: status === 'failed' ? 'clone failed' : null,
    version: '1',
    owner_user_id: 'user-1',
    stats: null,
    last_sync_at: null,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('CodeGraph team lifecycle', () => {
  let dom: InstanceType<typeof JSDOM>;
  let root: ReturnType<typeof createRoot>;

  async function showTeam(teamId: string) {
    view.teamId = teamId;
    await act(async () => root.render(createElement(StrictMode, null, createElement(CodePage))));
  }

  async function tick(milliseconds: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
  }

  async function createGraph(status: 'pending' | 'processing' = 'processing') {
    code.create.mockResolvedValueOnce(detail(status));
    await act(async () => sourcesView.setFormRepo('https://example.com/repo.git'));
    await act(async () => sourcesView.submitCreate());
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    code.teamAssets.mockResolvedValue([]);
    code.registerMeta.mockResolvedValue(undefined);
    code.sync.mockResolvedValue(undefined);

    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(dom.window.document.createElement('div'));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it.each([
    ['failed', 'clone failed'],
    ['missing', 'graph missing'],
  ] as const)('stops polling %s graphs and keeps the error visible', async (status, sync_error) => {
    code.get.mockResolvedValue(detail(status, { sync_error }));
    await showTeam('team-1');
    await createGraph();
    await tick(24000);

    expect(code.get.mock.calls).toEqual([['graph-1']]);
    expect(sourcesView.filteredSources).toMatchObject([{ status, sync_error }]);
  });

  it.each(['pending', 'processing'] as const)('polls immediately and every eight seconds while %s', async (status) => {
    code.get.mockResolvedValue(detail(status));
    await showTeam('team-1');
    await createGraph(status);

    expect(code.get).toHaveBeenCalledTimes(1);
    await tick(7999);
    expect(code.get).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(code.get).toHaveBeenCalledTimes(2);
  });

  it('restarts polling on Sync and stops again once ready', async () => {
    const ready = detail('ready');
    code.get
      .mockResolvedValueOnce(detail('failed'))
      .mockResolvedValueOnce(detail('processing'))
      .mockResolvedValueOnce(ready);
    code.registerMeta.mockImplementation(async () => {
      code.teamAssets.mockResolvedValue([ready]);
    });
    await showTeam('team-1');
    await createGraph();
    await tick(8000);
    expect(code.get).toHaveBeenCalledTimes(1);

    await act(async () => sourcesView.handleSync('graph-1'));
    expect(code.sync.mock.calls).toEqual([['graph-1']]);
    expect(code.get).toHaveBeenCalledTimes(2);
    expect(sourcesView.filteredSources).toMatchObject([{ status: 'processing' }]);

    await tick(8000);
    await tick(16000);
    expect(code.registerMeta.mock.calls).toEqual([['team-1', 'graph-1']]);
    expect(code.get).toHaveBeenCalledTimes(3);
    expect(sourcesView.filteredSources).toEqual([ready]);
  });

  it('drops the previous team’s error card and open details', async () => {
    const next = detail('ready', { team_id: 'team-2', code_graph_id: 'graph-2' });
    code.teamAssets.mockImplementation(async (teamId: string) => teamId === 'team-2' ? [next] : []);
    code.get.mockResolvedValue(detail('failed'));
    await showTeam('team-1');
    await createGraph();
    await act(async () => sourcesView.openDetail('graph-1'));
    expect(sourcesView.selected?.sync_error).toBe('clone failed');

    await showTeam('team-2');
    expect(sourcesView.subView).toBe('list');
    expect(sourcesView.selected).toBeUndefined();
    expect(sourcesView.displaySources).toEqual([next]);

    await showTeam('team-1');
    expect(sourcesView.displaySources).toEqual([]);
  });

  it('loads the current team after the StrictMode mount replay', async () => {
    const ready = detail('ready');
    code.teamAssets.mockResolvedValue([ready]);

    await showTeam('team-1');

    expect(sourcesView.loading).toBe(false);
    expect(sourcesView.displaySources).toEqual([ready]);
  });

  it('discards a late ready response even after switching back to the original team', async () => {
    const pending = deferred<CodeGraphDetail>();
    code.get.mockReturnValueOnce(pending.promise).mockResolvedValue(detail('processing'));
    await showTeam('team-1');
    await createGraph();

    await showTeam('team-2');
    await showTeam('team-1');
    await act(async () => pending.resolve(detail('ready')));
    await tick(16000);

    expect(code.registerMeta).not.toHaveBeenCalled();
    expect(code.get.mock.calls).toEqual([['graph-1']]);
    expect(sourcesView.displaySources).toEqual([]);
  });

  it('leaves the active team alone when a creation for the previous team completes', async () => {
    const next = detail('ready', { team_id: 'team-2', code_graph_id: 'graph-2' });
    const pending = deferred<CodeGraphDetail>();
    code.create.mockReturnValueOnce(pending.promise);
    code.get.mockResolvedValue(detail('pending'));
    code.teamAssets.mockImplementation(async (teamId: string) => teamId === 'team-2' ? [next] : []);
    await showTeam('team-1');
    await act(async () => sourcesView.setFormRepo('https://example.com/repo.git'));
    let submitted!: Promise<void>;
    await act(async () => { submitted = sourcesView.submitCreate(); });

    await showTeam('team-2');
    code.teamAssets.mockClear();
    await act(async () => { pending.resolve(detail('pending')); await submitted; });

    expect(sourcesView.displaySources).toEqual([next]);
    expect(notify.info).not.toHaveBeenCalled();
    expect(code.teamAssets).not.toHaveBeenCalled();
    expect(code.get).not.toHaveBeenCalled();
  });

  it('uses the refreshed team list when it reports a failed graph recovered', async () => {
    const ready = detail('ready');
    code.get.mockResolvedValue(detail('failed'));
    await showTeam('team-1');
    await createGraph();

    await act(async () => sourcesView.fetchSources());
    expect(sourcesView.filteredSources).toMatchObject([{ status: 'failed', sync_error: 'clone failed' }]);

    code.teamAssets.mockResolvedValue([ready]);
    await act(async () => sourcesView.fetchSources());
    await tick(16000);

    expect(sourcesView.filteredSources).toEqual([ready]);
    expect(code.get).toHaveBeenCalledTimes(1);
    expect(code.sync).not.toHaveBeenCalled();
  });

  it('reloads only the server list when remounting after a failure', async () => {
    const ready = detail('ready', { code_graph_id: 'registered-graph' });
    code.get.mockResolvedValue(detail('failed'));
    await showTeam('team-1');
    await createGraph();
    expect(sourcesView.displaySources).toMatchObject([{ code_graph_id: 'graph-1', status: 'failed' }]);

    code.teamAssets.mockResolvedValue([ready]);
    await act(async () => root.unmount());
    root = createRoot(dom.window.document.createElement('div'));
    await showTeam('team-1');
    await tick(16000);

    expect(sourcesView.displaySources).toEqual([ready]);
    expect(code.get).toHaveBeenCalledTimes(1);
    expect(code.sync).not.toHaveBeenCalled();
  });
});
