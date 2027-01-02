import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicUser } from '@/lib/api/types';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  seedDisplayNameCache: vi.fn(),
}));

vi.mock('@/lib/api/users', () => ({
  usersApi: { list: mocks.list },
}));

vi.mock('@/services/user-profile-store', () => ({
  seedDisplayNameCache: mocks.seedDisplayNameCache,
}));

import { useUserNames } from '../useUserNames';

function makeUser(userId: string, username: string, displayName?: string): PublicUser {
  return {
    user_id: userId,
    auth_provider: 'test',
    external_id: userId,
    username,
    display_name: displayName,
    status: 'active',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('useUserNames', () => {
  beforeEach(() => {
    mocks.list.mockReset();
    mocks.seedDisplayNameCache.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries a transient batch failure and publishes the recovered name', async () => {
    vi.useFakeTimers();
    mocks.list
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce([makeUser('u1', 'alice', 'Alice')]);

    const { result } = renderHook(() => useUserNames(['u1']));
    await flushPromises();

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(result.current('u1')).toBe('u1');
    expect(mocks.seedDisplayNameCache).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1499);
    });
    expect(mocks.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(result.current('u1')).toBe('Alice');
    expect(mocks.seedDisplayNameCache).toHaveBeenCalledWith([{ user_id: 'u1', username: 'Alice' }]);
  });

  it('backs off consecutive failures instead of retrying in a tight loop', async () => {
    vi.useFakeTimers();
    mocks.list.mockRejectedValue(new Error('still unavailable'));

    const { unmount } = renderHook(() => useUserNames(['u1']));
    await flushPromises();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    let calls = 1;
    for (const delay of [1500, 3000, 6000, 12_000, 15_000, 15_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay - 1);
      });
      expect(mocks.list).toHaveBeenCalledTimes(calls);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      calls += 1;
      expect(mocks.list).toHaveBeenCalledTimes(calls);
    }

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.list).toHaveBeenCalledTimes(calls);
  });

  it('keeps successful batches and retries only the failed remainder', async () => {
    vi.useFakeTimers();
    const userIds = Array.from({ length: 101 }, (_, index) => `u${String(index).padStart(3, '0')}`);
    mocks.list
      .mockResolvedValueOnce([makeUser('u000', 'first')])
      .mockRejectedValueOnce(new Error('second batch failed'))
      .mockResolvedValueOnce([makeUser('u100', 'last')]);

    const { result } = renderHook(() => useUserNames(userIds));
    await flushPromises();
    await flushPromises();

    expect(mocks.list).toHaveBeenNthCalledWith(1, { user_ids: userIds.slice(0, 100) });
    expect(mocks.list).toHaveBeenNthCalledWith(2, { user_ids: ['u100'] });
    expect(result.current('u000')).toBe('first');
    expect(result.current('u100')).toBe('u100');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });

    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(mocks.list).toHaveBeenNthCalledWith(3, { user_ids: ['u100'] });
    expect(result.current('u100')).toBe('last');
  });

  it('settles a successful lookup with no matches without polling it forever', async () => {
    vi.useFakeTimers();
    mocks.list.mockResolvedValueOnce([]);

    const { result } = renderHook(() => useUserNames(['hidden-user']));
    await flushPromises();

    expect(mocks.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(result.current('hidden-user')).toBe('hidden-user');
    expect(mocks.seedDisplayNameCache).not.toHaveBeenCalled();
  });

  it('only seeds the shared cache with usable names for requested ids', async () => {
    mocks.list.mockResolvedValueOnce([
      makeUser('u1', 'fallback-name', '   '),
      makeUser('u2', '   ', ''),
      makeUser('unexpected', 'outsider', 'Outsider'),
    ]);

    const { result } = renderHook(() => useUserNames(['u1', 'u2']));
    await flushPromises();

    expect(result.current('u1')).toBe('fallback-name');
    expect(result.current('u2')).toBe('u2');
    expect(mocks.seedDisplayNameCache).toHaveBeenCalledWith([
      { user_id: 'u1', username: 'fallback-name' },
    ]);
  });

  it('ignores a stale response after the requested ids change', async () => {
    const oldRequest = deferred<PublicUser[]>();
    const newRequest = deferred<PublicUser[]>();
    mocks.list
      .mockImplementationOnce(() => oldRequest.promise)
      .mockImplementationOnce(() => newRequest.promise);

    const { result, rerender } = renderHook(({ ids }) => useUserNames(ids), {
      initialProps: { ids: ['old'] },
    });
    expect(mocks.list).toHaveBeenCalledTimes(1);

    rerender({ ids: ['new'] });
    expect(mocks.list).toHaveBeenCalledTimes(2);

    await act(async () => {
      newRequest.resolve([makeUser('new', 'new-name', 'New Name')]);
      await newRequest.promise;
    });
    expect(result.current('new')).toBe('New Name');

    await act(async () => {
      oldRequest.resolve([makeUser('old', 'old-name', 'Old Name')]);
      await oldRequest.promise;
    });
    expect(result.current('new')).toBe('New Name');
    expect(result.current('old')).toBe('old');
    expect(mocks.seedDisplayNameCache).toHaveBeenCalledTimes(1);
    expect(mocks.seedDisplayNameCache).toHaveBeenCalledWith([
      { user_id: 'new', username: 'New Name' },
    ]);
  });

  it('does not seed shared cache or retry after unmount', async () => {
    vi.useFakeTimers();
    const pending = deferred<PublicUser[]>();
    mocks.list.mockImplementationOnce(() => pending.promise);

    const { unmount } = renderHook(() => useUserNames(['u1']));
    unmount();
    await act(async () => {
      pending.resolve([makeUser('u1', 'alice', 'Alice')]);
      await pending.promise;
    });

    expect(mocks.seedDisplayNameCache).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending retry when the requested ids change', async () => {
    vi.useFakeTimers();
    mocks.list
      .mockRejectedValueOnce(new Error('old request failed'))
      .mockResolvedValueOnce([makeUser('u2', 'bob', 'Bob')]);

    const { result, rerender } = renderHook(({ ids }) => useUserNames(ids), {
      initialProps: { ids: ['u1'] },
    });
    await flushPromises();
    expect(mocks.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender({ ids: ['u2'] });
      await Promise.resolve();
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(result.current('u2')).toBe('Bob');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });
});
