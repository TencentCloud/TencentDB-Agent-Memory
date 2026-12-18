import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useChatMemory } from './useChatMemory';

const api = vi.hoisted(() => ({
  teamAssets: vi.fn(),
  layer: vi.fn(),
  searchLayer: vi.fn(),
}));
vi.mock('@/lib/teamApi', () => ({ chatMemoryApi: api }));
vi.mock('@/services', () => ({
  useTeams: () => ({ activeTeamId: 'team-a' }),
  useAgents: () => ({ agents: [] }),
}));
vi.mock('@/components/LoginGate', () => ({ readAuth: () => ({ user_id: 'reader' }) }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { error: vi.fn() } } }));

it('keeps L0/L1 counts, search and delayed pages in the selected view', async () => {
  const id = 'chat_memory-team-a-agt-1';
  api.teamAssets.mockResolvedValue({
    items: [
      {
        id,
        scope: 'team',
        uploaded_by_user_id: 'owner',
        layer_counts: { L0_messages: 625, L1: 192, L2: 12, L3: 1 },
      },
    ],
  });
  let finish!: () => void;
  api.layer.mockImplementation(async (_id, layer, limit, _offset, options) => {
    const mine = options.view === 'mine';
    if (mine && options.beforeTs)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    const items = [{ id: mine ? 'mine' : 'owner', created_at: '2026-10-01T00:00:00Z' }];
    return { layer, items, total: limit === 1 ? (mine ? 25 : 625) : 2 };
  });
  api.searchLayer.mockResolvedValue({ items: [] });
  const { result } = renderHook(() => useChatMemory());
  act(() => result.current.setScopeTab('team'));
  await waitFor(() => expect(result.current.blocks).toHaveLength(1));
  act(() => {
    result.current.setLayer('L0');
    result.current.setSelectedId(id);
  });
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe('mine'));
  expect(result.current.selected?.layerCounts.L0).toBe(25);
  expect(result.current.windowTotal).toBe(2);
  await result.current.searchLayer('L1', 'coffee');
  expect(api.searchLayer).toHaveBeenLastCalledWith(id, 'L1', 'coffee', 30, undefined, 'mine');

  let pending!: Promise<void>;
  act(() => {
    pending = result.current.handleL0LoadMore();
  });
  act(() => result.current.changeMemoryView('owner'));
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe('owner'));
  await act(async () => {
    finish();
    await pending;
  });
  expect(result.current.selected?.layers.L0.map((row) => row.id)).toEqual(['owner']);
  expect(result.current.selected?.layerCounts.L0).toBe(625);
  await result.current.searchLayer('L0', 'coffee');
  expect(api.searchLayer).toHaveBeenLastCalledWith(id, 'L0', 'coffee', 30, undefined, 'owner');
});

it('refetches selected block counts and the current layer after a list refresh', async () => {
  const id = 'chat_memory-team-a-agt-1';
  api.teamAssets.mockResolvedValue({
    items: [
      {
        id,
        scope: 'team',
        uploaded_by_user_id: 'owner',
        layer_counts: { L0_messages: 625, L1: 192, L2: 12, L3: 1 },
      },
    ],
  });
  api.layer.mockImplementation(async (_id, layer, limit, _offset, options) => {
    const mine = options.view === 'mine';
    return {
      layer,
      items: [{ id: mine ? 'mine' : 'owner', created_at: '2026-10-01T00:00:00Z' }],
      total: limit === 1 ? (mine ? 25 : 625) : 2,
    };
  });
  const { result } = renderHook(() => useChatMemory());
  act(() => result.current.setScopeTab('team'));
  await waitFor(() => expect(result.current.blocks).toHaveLength(1));
  act(() => {
    result.current.setLayer('L0');
    result.current.setSelectedId(id);
  });
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe('mine'));
  expect(result.current.selected?.layerCounts.L0).toBe(25);
  const callsBefore = api.layer.mock.calls.length;
  await act(async () => {
    await result.current.fetchBlocks();
  });
  await waitFor(() => expect(api.layer.mock.calls.length).toBeGreaterThan(callsBefore));
  await waitFor(() => expect(result.current.selected?.layerCounts.L0).toBe(25));
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe('mine'));
  expect(
    api.layer.mock.calls.some(
      (call, index) =>
        index >= callsBefore &&
        call[0] === id &&
        call[1] === 'L0' &&
        call[2] === 1 &&
        call[4]?.view === 'mine',
    ),
  ).toBe(true);
  expect(
    api.layer.mock.calls.some(
      (call, index) => index >= callsBefore && call[0] === id && call[1] === 'L0' && call[2] !== 1,
    ),
  ).toBe(true);
});

it('resets the view to mine when switching to another asset', async () => {
  const first = 'chat_memory-team-a-agt-1';
  const second = 'chat_memory-team-a-agt-2';
  api.teamAssets.mockResolvedValue({
    items: [
      {
        id: first,
        scope: 'team',
        uploaded_by_user_id: 'owner-a',
        layer_counts: { L0_messages: 625, L1: 192, L2: 12, L3: 1 },
      },
      {
        id: second,
        scope: 'team',
        uploaded_by_user_id: 'owner-b',
        layer_counts: { L0_messages: 10, L1: 5, L2: 1, L3: 1 },
      },
    ],
  });
  api.layer.mockImplementation(async (id, layer, limit, _offset, options) => {
    const mine = options.view === 'mine';
    return {
      layer,
      items: [{ id: `${id}:${mine ? 'mine' : 'owner'}`, created_at: '2026-10-01T00:00:00Z' }],
      total: limit === 1 ? (mine ? 25 : 625) : 2,
    };
  });
  const { result } = renderHook(() => useChatMemory());
  act(() => result.current.setScopeTab('team'));
  await waitFor(() => expect(result.current.blocks).toHaveLength(2));
  act(() => {
    result.current.setLayer('L0');
    result.current.setSelectedId(first);
  });
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe(`${first}:mine`));
  act(() => result.current.changeMemoryView('owner'));
  await waitFor(() => expect(result.current.memoryView).toBe('owner'));
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe(`${first}:owner`));
  act(() => result.current.setSelectedId(second));
  await waitFor(() => expect(result.current.memoryView).toBe('mine'));
  await waitFor(() => expect(result.current.selected?.layers.L0[0]?.id).toBe(`${second}:mine`));
  await waitFor(() => expect(result.current.selected?.layerCounts.L0).toBe(25));
});
