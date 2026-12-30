import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMemoryBlock, ChatMemoryLayerItem } from '@/lib/teamApi';

const mocks = vi.hoisted(() => ({
  agentFixed: vi.fn(),
  teamAssets: vi.fn(),
  layer: vi.fn(),
  importMemory: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  notifyWarning: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return {
    useTranslation: () => ({ t }),
    initReactI18next: { type: '3rdParty', init: () => {} },
  };
});

vi.mock('@/services', () => {
  const activeTeam = { team_id: 'team-1', name: 'Team 1' };
  const agents = [
    { agent_id: 'agent-1', name: 'Agent 1', owner_user_id: 'user-1' },
    { agent_id: 'agent-2', name: 'Agent 2', owner_user_id: 'user-1' },
  ];
  return {
    useTeams: () => ({
      activeTeamId: 'team-1',
      activeTeam,
    }),
    useAgents: () => ({
      agents,
    }),
  };
});

vi.mock('@/components/LoginGate', () => {
  const auth = { user_id: 'user-1' };
  return {
    readAuth: () => auth,
  };
});

vi.mock('@/lib/tea-bridge', () => ({
  tea: {
    notify: {
      success: mocks.notifySuccess,
      error: mocks.notifyError,
      warning: mocks.notifyWarning,
    },
    confirm: vi.fn(),
  },
  confirmThenRun: vi.fn(),
}));

vi.mock('@/lib/teamApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/teamApi')>();
  return {
    ...actual,
    chatMemoryApi: {
      ...actual.chatMemoryApi,
      agentFixed: mocks.agentFixed,
      teamAssets: mocks.teamAssets,
      layer: mocks.layer,
      import: mocks.importMemory,
    },
  };
});

import { useChatMemory } from '../useChatMemory';

function makeBlock(agentId: string, l0Count = 0): ChatMemoryBlock {
  return {
    id: `chat_memory-team-1-${agentId}`,
    title: `Memory ${agentId}`,
    summary: '',
    uploaded_by_user_id: 'user-1',
    updated_at_ms: 1_700_000_000_000,
    agent_id: agentId,
    scope: 'team',
    layer_counts: { L0_messages: l0Count, L1: 0, L2: 0, L3: 0 },
  };
}

describe('useChatMemory handleImport L0 refresh regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('向当前选中空 L0 块所属 agent 导入 1 条消息后，应刷新 L0 列表、计数与 l0Ended 状态', async () => {
    const blockId = 'chat_memory-team-1-agent-1';
    let l0Items: ChatMemoryLayerItem[] = [];

    mocks.agentFixed.mockImplementation(async () => ({
      items: [makeBlock('agent-1', l0Items.length)],
      total: 1,
    }));

    mocks.layer.mockImplementation(async (_blockId: string, layer: string, limit: number) => {
      if (layer === 'L0') {
        return {
          layer: 'L0',
          items: limit === 1 ? l0Items.slice(0, 1) : l0Items,
          total: l0Items.length,
          limit,
          offset: 0,
        };
      }
      return { layer, items: [], total: 0, limit, offset: 0 };
    });

    mocks.importMemory.mockImplementation(async () => {
      l0Items = [
        {
          id: 'msg-1',
          role: 'user',
          title: 'user',
          body: 'hello memory',
          created_at: new Date().toISOString(),
        },
      ];
      return {
        imported: true,
        block_id: blockId,
        session_id: 'sess-1',
        accepted_count: 1,
      };
    });

    const { result } = renderHook(() => useChatMemory({ activeTeamId: 'team-1' }));

    await waitFor(() => {
      expect(result.current.blocks).toHaveLength(1);
    });

    await act(async () => {
      result.current.setSelectedId(blockId);
      result.current.setLayer('L0');
    });

    await waitFor(() => {
      expect(result.current.selected?.id).toBe(blockId);
      expect(result.current.layerLoading).toBe(false);
      expect(result.current.selected?.l0Ended).toBe(true);
      expect(result.current.selected?.layers.L0).toEqual([]);
      expect(result.current.selected?.layerCounts.L0).toBe(0);
    });

    const initialTimeEnd = result.current.timeRange.end;
    const l0CallsBeforeImport = mocks.layer.mock.calls.filter(
      (call) => call[0] === blockId && call[1] === 'L0',
    ).length;

    await new Promise((resolve) => setTimeout(resolve, 10));

    await act(async () => {
      await result.current.handleImport({
        agent_id: 'agent-1',
        messages: [{ role: 'user', content: 'hello memory' }],
      });
    });

    await waitFor(() => {
      const l0CallsAfterImport = mocks.layer.mock.calls.filter(
        (call) => call[0] === blockId && call[1] === 'L0',
      ).length;
      expect(l0CallsAfterImport).toBeGreaterThan(l0CallsBeforeImport);
      expect(result.current.selected?.layers.L0).toHaveLength(1);
      expect(result.current.selected?.layers.L0[0]?.body).toBe('hello memory');
      expect(result.current.selected?.layerCounts.L0).toBe(1);
      expect(result.current.selected?.l0Ended).toBe(false);
      expect(result.current.windowTotal).toBe(1);
      expect(result.current.timeRange.end).not.toBe(initialTimeEnd);
    });
  });

  it('向非当前选中 agent 导入消息时，不触发当前选中块的层刷新', async () => {
    const selectedBlockId = 'chat_memory-team-1-agent-1';
    const otherBlockId = 'chat_memory-team-1-agent-2';
    const existingL0: ChatMemoryLayerItem[] = [
      {
        id: 'msg-existing',
        role: 'user',
        title: 'user',
        body: 'existing message',
        created_at: new Date().toISOString(),
      },
    ];

    mocks.agentFixed.mockResolvedValue({
      items: [makeBlock('agent-1', 1)],
      total: 1,
    });

    mocks.layer.mockImplementation(async (_blockId: string, layer: string, limit: number) => {
      if (layer === 'L0') {
        return {
          layer: 'L0',
          items: limit === 1 ? existingL0.slice(0, 1) : existingL0,
          total: existingL0.length,
          limit,
          offset: 0,
        };
      }
      return { layer, items: [], total: 0, limit, offset: 0 };
    });

    mocks.importMemory.mockResolvedValue({
      imported: true,
      block_id: otherBlockId,
      session_id: 'sess-2',
      accepted_count: 1,
    });

    const { result } = renderHook(() => useChatMemory({ activeTeamId: 'team-1' }));

    await waitFor(() => {
      expect(result.current.blocks).toHaveLength(1);
    });

    await act(async () => {
      result.current.setSelectedId(selectedBlockId);
      result.current.setLayer('L0');
    });

    await waitFor(() => {
      expect(result.current.selected?.id).toBe(selectedBlockId);
      expect(result.current.layerLoading).toBe(false);
      expect(result.current.selected?.layers.L0).toHaveLength(1);
    });

    const initialTimeRange = { ...result.current.timeRange };
    const layerCallsBeforeImport = mocks.layer.mock.calls.length;

    await act(async () => {
      await result.current.handleImport({
        agent_id: 'agent-2',
        messages: [{ role: 'user', content: 'for another agent' }],
      });
    });

    await waitFor(() => {
      expect(mocks.agentFixed).toHaveBeenCalledTimes(2);
    });

    expect(mocks.layer.mock.calls).toHaveLength(layerCallsBeforeImport);
    expect(result.current.selected?.id).toBe(selectedBlockId);
    expect(result.current.selected?.layers.L0).toEqual(existingL0);
    expect(result.current.timeRange).toEqual(initialTimeRange);
  });

  it('普通工具栏同 scope 刷新列表时，保留已选中块与已加载 L0 缓存且不额外重拉层接口', async () => {
    const blockId = 'chat_memory-team-1-agent-1';
    const existingL0: ChatMemoryLayerItem[] = [
      {
        id: 'msg-1',
        role: 'user',
        title: 'user',
        body: 'cached message',
        created_at: new Date().toISOString(),
      },
    ];

    mocks.agentFixed.mockResolvedValue({
      items: [makeBlock('agent-1', 1)],
      total: 1,
    });

    mocks.layer.mockImplementation(async (_blockId: string, layer: string, limit: number) => {
      if (layer === 'L0') {
        return {
          layer: 'L0',
          items: limit === 1 ? existingL0.slice(0, 1) : existingL0,
          total: existingL0.length,
          limit,
          offset: 0,
        };
      }
      return { layer, items: [], total: 0, limit, offset: 0 };
    });

    const { result } = renderHook(() => useChatMemory({ activeTeamId: 'team-1' }));

    await waitFor(() => {
      expect(result.current.blocks).toHaveLength(1);
    });

    await act(async () => {
      result.current.setSelectedId(blockId);
      result.current.setLayer('L0');
    });

    await waitFor(() => {
      expect(result.current.selected?.id).toBe(blockId);
      expect(result.current.layerLoading).toBe(false);
      expect(result.current.selected?.layers.L0).toEqual(existingL0);
      expect(result.current.selected?.layerCounts.L0).toBe(1);
      expect(result.current.selected?.l0Ended).toBe(false);
    });

    const layerCallsBeforeRefresh = mocks.layer.mock.calls.length;

    await act(async () => {
      await result.current.fetchBlocks();
    });

    expect(mocks.agentFixed).toHaveBeenCalledTimes(2);
    expect(mocks.layer.mock.calls).toHaveLength(layerCallsBeforeRefresh);
    expect(result.current.selected?.id).toBe(blockId);
    expect(result.current.selected?.layers.L0).toEqual(existingL0);
    expect(result.current.selected?.layerCounts.L0).toBe(1);
    expect(result.current.selected?.l0Ended).toBe(false);
  });
});
