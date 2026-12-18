import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ChatMemoryPanel from './ChatMemoryPanel';

const store = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../hooks/useChatMemory', () => ({ useChatMemory: () => store.current }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('tea-component', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
  Segment: () => <div />,
  Select: () => <div />,
}));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { success: vi.fn(), error: vi.fn() } } }));
vi.mock('@/lib/teamApi', () => ({ chatMemoryApi: { allocate: vi.fn() } }));
vi.mock('@/components/asset/AssetPageHeader', () => ({ AssetPageHeader: () => <div /> }));
vi.mock('@/components/asset/AssetSplitLayout', () => ({
  AssetSplitLayout: ({ sidebar, detail }: { sidebar?: React.ReactNode; detail?: React.ReactNode }) => (
    <div>
      {sidebar}
      {detail}
    </div>
  ),
}));
vi.mock('@/components/asset/AssetListPanel', () => ({
  AssetListPanel: ({
    items,
    renderItem,
  }: {
    items: Array<{ id: string }>;
    renderItem: (item: { id: string }) => React.ReactNode;
  }) => <div>{items.map((item) => <div key={item.id}>{renderItem(item)}</div>)}</div>,
  AssetItemBadges: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AssetItemTime: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/components/asset/UserBadge', () => ({ UserBadge: () => <span /> }));
vi.mock('./BlockDetail', () => ({ BlockDetail: () => <div /> }));
vi.mock('./ImportBlockDialog', () => ({ ImportBlockDialog: () => <div /> }));
vi.mock('./AllocateMemoryDialog', () => ({ AllocateMemoryDialog: () => <div /> }));

function makeStore(overrides: Record<string, unknown> = {}) {
  return {
    activeTeam: undefined,
    activeTeamId: 'team-a',
    currentUserId: 'reader',
    memoryView: 'mine',
    changeMemoryView: vi.fn(),
    ownedTeamAgents: [],
    scopeTabLabels: { team: 'team', fixed: 'fixed' },
    blocks: [],
    blocksLoading: false,
    selectedId: null,
    setSelectedId: vi.fn(),
    layer: 'L1',
    setLayer: vi.fn(),
    layerLoading: false,
    layerItemLoadingId: null,
    l0MoreLoading: false,
    timeRange: { start: '', end: '' },
    setTimeRange: vi.fn(),
    rangeTooLarge: false,
    showImport: false,
    setShowImport: vi.fn(),
    showAllocate: false,
    setShowAllocate: vi.fn(),
    scopeTab: 'team',
    setScopeTab: vi.fn(),
    agentFilter: '',
    setAgentFilter: vi.fn(),
    selected: null,
    layerPage: 0,
    pageSize: 20,
    windowTotal: 0,
    filtered: [],
    fetchBlocks: vi.fn(),
    handleLayerPageChange: vi.fn(),
    handleL0LoadMore: vi.fn(),
    handleLayerItemLoad: vi.fn(),
    handleSaveLayerItem: vi.fn(),
    searchLayer: vi.fn(),
    refreshLayer: vi.fn(),
    handleDeleteBlock: vi.fn(),
    handleImport: vi.fn(),
    handleToggleScope: vi.fn(),
    agentLabel: (id?: string) => id ?? '',
    allocatableAgents: () => [],
    isSelfChatMemory: () => false,
    ...overrides,
  };
}

it('shows the asset all-time L0 count on list cards regardless of view counts', () => {
  const block = {
    id: 'chat_memory-team-a-agt-1',
    title: 'Shared memory',
    summary: '',
    tags: [],
    updated_at_ms: 1760000000000,
    uploaded_by_user_id: 'owner',
    scope: 'team',
    layer_counts: { L0_messages: 625, L1: 192, L2: 12, L3: 1 },
    layers: { L0: [], L1: [], L2: [], L3: [] },
    layerCounts: { L0: undefined, L1: undefined, L2: 12, L3: 1 },
  };
  store.current = makeStore({ blocks: [block], filtered: [block] });
  render(<ChatMemoryPanel />);
  expect(screen.getByText('625')).toBeInTheDocument();
});
