import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useChatMemory } from './useChatMemory';

const api = vi.hoisted(() => ({
  agentFixed: vi.fn(),
  teamAssets: vi.fn(),
  layer: vi.fn(),
  searchLayer: vi.fn(),
}));
const agents = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k }) };
});
vi.mock('@/lib/teamApi', () => ({ chatMemoryApi: api }));
vi.mock('@/services', () => ({
  useTeams: () => ({ activeTeamId: 'team-a', activeTeam: { name: 'Team A' } }),
  useAgents: () => ({ agents: agents.current }),
}));
vi.mock('@/components/LoginGate', () => ({ readAuth: () => ({ user_id: 'reader' }) }));
vi.mock('@/lib/tea-bridge', () => ({
  tea: { notify: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } },
  confirmThenRun: vi.fn(),
}));

const teamAgent = {
  agent_id: 'agt-1',
  team_id: 'team-a',
  owner_user_id: 'owner',
  name: 'Shared Agent',
  visibility: 'team',
};
const ownAgent = {
  agent_id: 'agt-2',
  team_id: 'team-a',
  owner_user_id: 'reader',
  name: 'My Agent',
  visibility: 'private',
};

describe('useChatMemory member agent selector', () => {
  it('selects a team-visible agent owned by someone else when the member owns no agent', async () => {
    agents.current = [teamAgent];
    api.agentFixed.mockResolvedValue({
      items: [
        {
          id: 'chat_memory-team-a-agt-1',
          title: 'Memory of Shared Agent',
          summary: '',
          uploaded_by_user_id: 'owner',
          updated_at_ms: 1,
          layer_counts: { L0_messages: 0, L1: 0, L2: 0, L3: 0 },
          scope: 'private',
          agent_id: 'agt-1',
        },
      ],
      total: 1,
    });

    const { result } = renderHook(() => useChatMemory());

    await waitFor(() => expect(result.current.agentFilter).toBe('agt-1'));
    await waitFor(() => expect(api.agentFixed).toHaveBeenCalledWith('agt-1'));
    expect(result.current.ownedTeamAgents).toHaveLength(0);
    expect(result.current.visibleTeamAgents.map((a) => a.agent_id)).toEqual(['agt-1']);
    await waitFor(() => expect(result.current.blocks).toHaveLength(1));
  });

  it('prefers the member own agent by default and still allows switching to a shared agent', async () => {
    agents.current = [teamAgent, ownAgent];
    api.agentFixed.mockResolvedValue({ items: [], total: 0 });

    const { result } = renderHook(() => useChatMemory());

    await waitFor(() => expect(result.current.agentFilter).toBe('agt-2'));
    expect(result.current.visibleTeamAgents.map((a) => a.agent_id)).toEqual(['agt-2', 'agt-1']);

    act(() => result.current.setAgentFilter('agt-1'));
    await waitFor(() => expect(api.agentFixed).toHaveBeenCalledWith('agt-1'));
  });
});
