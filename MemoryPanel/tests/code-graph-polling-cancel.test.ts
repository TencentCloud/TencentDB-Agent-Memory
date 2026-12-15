import { describe, expect, it, vi } from 'vitest';
import type { CodeGraphDetail } from '../web/src/lib/api/knowledge-api';
import { pollOnce, reconcileTracked } from '../web/src/lib/codeGraphPolling';

function makeGraph(patch: Partial<CodeGraphDetail>): CodeGraphDetail {
  return {
    code_graph_id: 'cg-alpha',
    team_id: 'team-alpha',
    repo_name: 'org/alpha',
    repo_url: 'https://github.com/org/alpha.git',
    branch: 'main',
    commit_hash: null,
    service_url: null,
    summary: null,
    status: 'processing',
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

describe('codeGraphPolling cancellation and resume on team switch (#1942)', () => {
  it('skips onReady and returns empty outcome when cancelled while get() is in flight', async () => {
    let cancelled = false;
    const onReady = vi.fn();
    let resolveGet!: (detail: CodeGraphDetail) => void;
    const get = vi.fn(
      () =>
        new Promise<CodeGraphDetail>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const runPromise = pollOnce([makeGraph({ status: 'processing' })], {
      get,
      onReady,
      isCancelled: () => cancelled,
    });

    cancelled = true;
    resolveGet(makeGraph({ status: 'ready' }));

    const outcome = await runPromise;
    expect(onReady).not.toHaveBeenCalled();
    expect(outcome).toEqual({ remove: [], updates: [] });
  });

  it('resumes processing and owner-owned unregistered ready graphs when returning to a team', () => {
    const processing = makeGraph({ code_graph_id: 'cg-building', status: 'processing', meta_status: 'unregistered' });
    const unregisteredReadyOwn = makeGraph({ code_graph_id: 'cg-ready-own', status: 'ready', meta_status: 'unregistered', owner_user_id: 'usr-admin' });
    const unregisteredReadyOther = makeGraph({ code_graph_id: 'cg-ready-other', status: 'ready', meta_status: 'unregistered', owner_user_id: 'usr-other' });
    const registeredReady = makeGraph({ code_graph_id: 'cg-registered', status: 'ready', meta_status: 'registered' });

    const resumed = reconcileTracked(
      [],
      [processing, unregisteredReadyOwn, unregisteredReadyOther, registeredReady],
      'usr-admin',
    );
    expect(resumed.map((x) => x.code_graph_id)).toEqual(['cg-building', 'cg-ready-own']);

    const skipped = reconcileTracked(
      [],
      [processing, unregisteredReadyOwn, unregisteredReadyOther, registeredReady],
      'usr-admin',
      new Set(['cg-ready-own']),
    );
    expect(skipped.map((x) => x.code_graph_id)).toEqual(['cg-building']);
  });
});
