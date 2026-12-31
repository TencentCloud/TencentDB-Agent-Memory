import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeGraphDetail } from '@/lib/api/knowledge-api';

const mocks = vi.hoisted(() => ({
  teamAssets: vi.fn(),
  get: vi.fn(),
  registerMeta: vi.fn(),
  agentFixed: vi.fn(),
  deleteCode: vi.fn(),
  confirm: vi.fn(),
  usePageActive: vi.fn(() => true),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
  notifySuccess: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key;
  return {
    useTranslation: () => ({ t }),
  };
});

vi.mock('@/lib/api/knowledge-api', () => ({
  knowledgeApi: {
    code: {
      teamAssets: mocks.teamAssets,
      get: mocks.get,
      registerMeta: mocks.registerMeta,
      agentFixed: mocks.agentFixed,
      delete: mocks.deleteCode,
    },
  },
}));

vi.mock('@/services', () => {
  const emptyAgents: unknown[] = [];
  return {
    useTeams: () => ({ activeTeam: null }),
    useAgents: () => ({ agents: emptyAgents }),
  };
});

vi.mock('@/lib/page-active', () => ({
  usePageActive: () => mocks.usePageActive(),
}));

vi.mock('@/components/LoginGate', () => ({
  readAuth: () => ({ user_id: 'usr-admin' }),
}));

vi.mock('@/lib/tea-bridge', () => ({
  tea: {
    confirm: mocks.confirm,
    notify: {
      error: mocks.notifyError,
      info: mocks.notifyInfo,
      success: mocks.notifySuccess,
    },
  },
}));

import { useCodeSources } from '../useCodeSources';

function makeUnregisteredReadyGraph(patch: Partial<CodeGraphDetail> = {}): CodeGraphDetail {
  return {
    code_graph_id: 'cg-alpha',
    team_id: 'team-alpha',
    repo_name: 'org/alpha',
    repo_url: 'https://github.com/org/alpha.git',
    branch: 'main',
    commit_hash: null,
    service_url: null,
    summary: null,
    status: 'ready',
    meta_status: 'unregistered',
    sync_error: null,
    version: '1',
    owner_user_id: 'usr-admin',
    stats: null,
    last_sync_at: null,
    created_at: '',
    updated_at: '',
    ...patch,
  };
}

/** Flush several microtask turns without advancing fake timers (stays at 0ms). */
async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('useCodeSources polling when registerMeta persistently fails', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.teamAssets.mockReset();
    mocks.get.mockReset();
    mocks.registerMeta.mockReset();
    mocks.agentFixed.mockReset().mockResolvedValue([]);
    mocks.deleteCode.mockReset().mockResolvedValue(undefined);
    mocks.confirm.mockReset().mockResolvedValue(true);
    mocks.usePageActive.mockReset().mockReturnValue(true);
    mocks.notifyError.mockReset();
    mocks.notifyInfo.mockReset();
    mocks.notifySuccess.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not tight-loop registerMeta or duplicate error toasts within 0ms / 8s when meta stays unregistered', async () => {
    const graph = makeUnregisteredReadyGraph();
    let teamAssetsCalls = 0;
    const deferredTeamAssets: Array<() => void> = [];
    mocks.teamAssets.mockImplementation(
      () =>
        new Promise<CodeGraphDetail[]>((resolve) => {
          teamAssetsCalls += 1;
          if (teamAssetsCalls === 1) {
            // Initial load resolves immediately
            resolve([graph]);
            return;
          }
          // Subsequent teamAssets calls (triggered from onReady) resolve asynchronously
          // after pollOnce finishes and applyPollOutcome empties inFlight (real network timing!)
          deferredTeamAssets.push(() => resolve(teamAssetsCalls > 10 ? [] : [graph]));
        }),
    );
    mocks.get.mockImplementation(async () => ({ ...graph }));
    mocks.registerMeta.mockRejectedValue(new Error('meta backend unavailable'));

    const { unmount } = renderHook(() => useCodeSources('team-alpha'));

    // Flush initial fetchSources + first pollOnce + registerMeta rejection + applyPollOutcome(remove)
    await flushMicrotasks(8);

    // Resolve any in-flight teamAssets() triggered by onReady (still at t = 0ms)
    while (deferredTeamAssets.length > 0 && teamAssetsCalls <= 10) {
      const next = deferredTeamAssets.shift()!;
      await act(async () => {
        next();
        await Promise.resolve();
      });
      await flushMicrotasks(6);
    }

    // At t = 0ms (before the 8s polling interval elapses), only 1 registration attempt and 1 error toast should occur
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
    expect(mocks.notifyError).toHaveBeenCalledTimes(1);

    // Advancing 7999ms still must not trigger a second attempt
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7999);
    });
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
    expect(mocks.notifyError).toHaveBeenCalledTimes(1);

    // At 8000ms the cooldown expires and triggers a single retry via fetchSources
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    while (deferredTeamAssets.length > 0 && teamAssetsCalls <= 10) {
      const next = deferredTeamAssets.shift()!;
      await act(async () => {
        next();
        await Promise.resolve();
      });
      await flushMicrotasks(6);
    }
    expect(mocks.registerMeta).toHaveBeenCalledTimes(2);
    expect(mocks.notifyError).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('cancels pending registerMeta retry after switching teams (unmount / remount with new teamId)', async () => {
    const graphAlpha = makeUnregisteredReadyGraph({
      code_graph_id: 'cg-alpha',
      team_id: 'team-alpha',
    });
    mocks.teamAssets.mockImplementation(async (teamId: string) =>
      teamId === 'team-alpha' ? [graphAlpha] : [],
    );
    mocks.get.mockImplementation(async () => ({ ...graphAlpha }));
    mocks.registerMeta.mockRejectedValue(new Error('meta backend unavailable'));

    // CodePage mounts CodeSourcesPanel with key={activeTeamId}, so switching teams unmounts the old team hook
    const alphaHook = renderHook(() => useCodeSources('team-alpha'));
    await flushMicrotasks(8);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
    expect(mocks.registerMeta).toHaveBeenLastCalledWith('team-alpha', 'cg-alpha');

    // Switch to team-beta before the 8s cooldown retry fires
    alphaHook.unmount();
    const betaHook = renderHook(() => useCodeSources('team-beta'));
    await flushMicrotasks(8);

    // Advance well past the 8s cooldown; old team-alpha retry must stay cancelled
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    await flushMicrotasks(6);

    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
    expect(mocks.teamAssets.mock.calls.filter(([id]) => id === 'team-alpha')).toHaveLength(1);

    betaHook.unmount();
  });

  it('keeps cooldown when another fetchSources runs during the 8s window', async () => {
    const graph = makeUnregisteredReadyGraph();
    mocks.teamAssets.mockResolvedValue([graph]);
    mocks.get.mockResolvedValue({ ...graph });
    mocks.registerMeta.mockRejectedValue(new Error('meta backend unavailable'));

    const { result, unmount } = renderHook(() => useCodeSources('team-alpha'));
    await flushMicrotasks(8);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    // Manual/tab-switch fetchSources within 8s must not re-enqueue the cooling-down graph
    await act(async () => {
      await result.current.fetchSources();
    });
    await flushMicrotasks(6);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
    expect(mocks.notifyError).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('pauses cooldown retry while hidden and resumes registerMeta retry once page becomes active again', async () => {
    const graph = makeUnregisteredReadyGraph();
    mocks.teamAssets.mockResolvedValue([graph]);
    mocks.get.mockResolvedValue({ ...graph });
    mocks.registerMeta.mockRejectedValue(new Error('meta backend unavailable'));

    const { rerender, unmount } = renderHook(() => useCodeSources('team-alpha'));
    await flushMicrotasks(8);
    expect(mocks.teamAssets).toHaveBeenCalledTimes(1);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    // User switches to another tab before the 8s cooldown expires
    mocks.usePageActive.mockReturnValue(false);
    rerender();

    // Passing the 8s cooldown while hidden must not fire any request
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    await flushMicrotasks(6);
    expect(mocks.teamAssets).toHaveBeenCalledTimes(1);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    // Returning to CodePage should resume the deferred retry once
    mocks.usePageActive.mockReturnValue(true);
    rerender();
    await flushMicrotasks(8);

    expect(mocks.teamAssets).toHaveBeenCalledTimes(2);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('does not trigger a stale retry after deleting the only pending graph or unmounting while hidden', async () => {
    const graph = makeUnregisteredReadyGraph();
    mocks.teamAssets.mockResolvedValue([graph]);
    mocks.get.mockResolvedValue({ ...graph });
    mocks.registerMeta.mockRejectedValue(new Error('meta backend unavailable'));

    const { result, rerender, unmount } = renderHook(() => useCodeSources('team-alpha'));
    await flushMicrotasks(8);
    expect(mocks.teamAssets).toHaveBeenCalledTimes(1);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    // Hide page while cooldown timer is pending -> moves cg-alpha into pendingMetaRetryIdsRef
    mocks.usePageActive.mockReturnValue(false);
    rerender();

    // Delete the sole pending graph (mock backend now returns empty list after delete)
    mocks.teamAssets.mockResolvedValue([]);
    await act(async () => {
      await result.current.handleDelete('cg-alpha');
    });
    await flushMicrotasks(6);
    expect(mocks.deleteCode).toHaveBeenCalledWith('cg-alpha');
    const teamAssetsCallsAfterDelete = mocks.teamAssets.mock.calls.length;

    // Switching back to active must not fire an extra deferred retry fetch
    mocks.usePageActive.mockReturnValue(true);
    rerender();
    await flushMicrotasks(8);

    expect(mocks.teamAssets).toHaveBeenCalledTimes(teamAssetsCallsAfterDelete);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    unmount();

    // Also verify switching teams (unmount) while hidden clears pending retries
    mocks.teamAssets.mockReset().mockResolvedValue([graph]);
    mocks.registerMeta.mockReset().mockRejectedValue(new Error('meta backend unavailable'));
    mocks.usePageActive.mockReturnValue(true);

    const alphaHook = renderHook(() => useCodeSources('team-alpha'));
    await flushMicrotasks(8);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);

    mocks.usePageActive.mockReturnValue(false);
    alphaHook.rerender();
    alphaHook.unmount();

    mocks.usePageActive.mockReturnValue(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    await flushMicrotasks(6);

    expect(mocks.teamAssets).toHaveBeenCalledTimes(1);
    expect(mocks.registerMeta).toHaveBeenCalledTimes(1);
  });
});
