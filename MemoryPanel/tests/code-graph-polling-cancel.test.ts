import { describe, expect, it, vi } from 'vitest';
import { pollOnce } from '../web/src/lib/codeGraphPolling';

describe('codeGraphPolling cancellation on team switch (#1942)', () => {
  it('skips onReady and stops updating when cancelled while get() is in flight', async () => {
    let cancelled = false;
    const onReady = vi.fn();
    let resolveGet!: (detail: any) => void;
    const get = vi.fn(
      () =>
        new Promise<any>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const runPromise = pollOnce(
      [
        {
          code_graph_id: 'cg-alpha',
          team_id: 'team-alpha',
          repo_url: 'https://github.com/org/alpha.git',
          repo_name: 'org/alpha',
          branch: 'main',
          status: 'processing',
        },
      ],
      { get, onReady, isCancelled: () => cancelled },
    );

    cancelled = true;
    resolveGet({
      code_graph_id: 'cg-alpha',
      team_id: 'team-alpha',
      repo_url: 'https://github.com/org/alpha.git',
      repo_name: 'org/alpha',
      branch: 'main',
      status: 'ready',
    });

    const outcome = await runPromise;
    expect(onReady).not.toHaveBeenCalled();
    expect(outcome).toEqual({ remove: [], updates: [] });
  });
});
