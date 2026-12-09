import { describe, expect, it, vi } from 'vitest';
import type { AssetCapabilityKey } from '../web/src/lib/api/users';
import {
  saveResourceToggle,
  type ResourceToggleState,
} from '../web/src/components/resource-toggle-save';

const wiki = 'llm_wiki.enabled';
const code = 'code_graph.enabled';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const requests = new Map<AssetCapabilityKey, symbol>();
  const states: Partial<Record<AssetCapabilityKey, ResourceToggleState>> = {};
  function submit(
    key: AssetCapabilityKey,
    save: () => Promise<unknown>,
    next = false,
  ) {
    return saveResourceToggle({
      requests,
      key,
      previous: states[key]?.enabled ?? true,
      next,
      save,
      update: (state) => { states[key] = state; },
    });
  }
  return { requests, states, submit };
}

describe('resource toggle save state', () => {
  it.each([[wiki, code], [code, wiki]] as const)(
    'keeps %s and %s independent when the first one resolves',
    async (first, second) => {
      const { states, submit } = setup();
      const responses = { [wiki]: deferred(), [code]: deferred() };
      const wikiSave = submit(wiki, () => responses[wiki].promise);
      const codeSave = submit(code, () => responses[code].promise);
      const saves = { [wiki]: wikiSave, [code]: codeSave };
      expect(states).toEqual({
        [wiki]: { enabled: false, status: 'saving' },
        [code]: { enabled: false, status: 'saving' },
      });

      responses[first].resolve();
      await expect(saves[first]).resolves.toBe(true);
      expect(states[first]).toEqual({ enabled: false, status: 'saved' });
      expect(states[second]).toEqual({ enabled: false, status: 'saving' });

      responses[second].resolve();
      await expect(saves[second]).resolves.toBe(true);
      expect(states[second]).toEqual({ enabled: false, status: 'saved' });
    },
  );

  it('rejects a duplicate call synchronously while the same key is pending', async () => {
    const { states, submit } = setup();
    const response = deferred();
    const save = vi.fn(() => response.promise);
    const first = submit(wiki, save);
    const duplicate = submit(wiki, save, true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(wiki, false);
    await expect(duplicate).resolves.toBe(false);
    expect(states[wiki]).toEqual({ enabled: false, status: 'saving' });
    response.resolve();
    await first;
  });

  it('rolls back only the failed key and preserves its error when another succeeds', async () => {
    const { states, submit } = setup();
    const failure = deferred();
    const success = deferred();
    const wikiSave = submit(wiki, () => failure.promise);
    const codeSave = submit(code, () => success.promise);
    failure.reject(new Error('Wiki update rejected'));
    await expect(wikiSave).resolves.toBe(false);
    expect(states[wiki]).toEqual({ enabled: true, status: 'failed', error: 'Wiki update rejected' });
    expect(states[code]).toEqual({ enabled: false, status: 'saving' });
    success.resolve();
    await codeSave;
    expect(states[wiki]?.status).toBe('failed');
    expect(states[code]).toEqual({ enabled: false, status: 'saved' });
    await expect(submit(wiki, async () => {})).resolves.toBe(true);
    expect(states[wiki]).toEqual({ enabled: false, status: 'saved' });
  });

  it('ignores a stale failure after invalidation, even for the same attempted value', async () => {
    const { requests, states, submit } = setup();
    const oldResponse = deferred();
    const newResponse = deferred();
    const oldSave = submit(wiki, () => oldResponse.promise);
    requests.clear();
    const newSave = submit(wiki, () => newResponse.promise);
    const currentRequest = requests.get(wiki);
    oldResponse.reject(new Error('Late response'));
    await expect(oldSave).resolves.toBe(false);
    expect(states[wiki]).toEqual({ enabled: false, status: 'saving' });
    expect(requests.get(wiki)).toBe(currentRequest);
    newResponse.resolve();
    await expect(newSave).resolves.toBe(true);
    expect(states[wiki]).toEqual({ enabled: false, status: 'saved' });
  });

  it('allows a retry after the save callback throws synchronously', async () => {
    const { requests, states, submit } = setup();
    await expect(submit(code, () => { throw new Error('Request failed'); })).resolves.toBe(false);
    expect(requests.has(code)).toBe(false);
    expect(states[code]).toEqual({ enabled: true, status: 'failed', error: 'Request failed' });
    await expect(submit(code, async () => {})).resolves.toBe(true);
    expect(states[code]).toEqual({ enabled: false, status: 'saved' });
  });
});
