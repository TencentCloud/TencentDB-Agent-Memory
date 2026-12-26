import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import SkillsPanel from '../components/SkillsPanel';
import { useSkillsPanel } from '../hooks/useSkillsPanel';

const { listSkills, listAssets, team } = vi.hoisted(() => ({
  listSkills: vi.fn(),
  listAssets: vi.fn(async () => [{ asset_id: '11', visibility: 'team' }]),
  team: { activeTeamId: 'team-a' },
}));

vi.mock('@/services', () => ({ useTeams: () => team }));
vi.mock('@/lib/panelSession', () => ({ getPanelSession: () => ({ user: { user_id: 'me' } }) }));
vi.mock('@/lib/teamApi', () => ({
  agentsApi: {
    list: async () => ['a', 'b'].map((id) => ({ agent_id: id, name: id, owner_user_id: 'me' })),
  },
  assetsApi: { list: listAssets, listAccessible: async () => [] },
}));
vi.mock('@/lib/api/skill-api', () => ({ listSkills, deleteSkillV3: vi.fn() }));
vi.mock('@/lib/tea-bridge', () => ({ tea: { notify: { success: vi.fn(), error: vi.fn() } } }));
vi.mock('../components/SkillDetailPane', () => ({ default: () => null }));
vi.mock('../components/ImportSkillDialog', () => ({ default: () => null }));
vi.mock('../components/ForkSkillDialog', () => ({ default: () => null }));

function catalog(total: number) {
  listSkills.mockImplementation(async ({ pagination: { offset = 0, limit } }) => ({
    total,
    items: Array.from({ length: total }, (_, i) => ({
      skill_id: String(i + 1),
      name: 'Skill ' + (i + 1),
      owner_agent_id: 'a',
      updated_at_ms: 0,
    })).slice(offset, offset + limit),
  }));
}

beforeEach(() => {
  team.activeTeamId = 'team-a';
  catalog(11);
});

const panel = () => <SkillsPanel currentUser="me" isAdmin={false} />;
const next = () => document.querySelector('.tea-pagination__nextbtn')!;
const prev = () => document.querySelector('.tea-pagination__prebtn')!;

it.each([0, 10])('does not show a pager for %i skills', async (total) => {
  catalog(total);
  render(panel());
  await screen.findByText(i18n.t('skills.count', { count: total }));
  expect(screen.queryAllByRole('listitem')).toHaveLength(total);
  expect(next()).toBeNull();
});

it.each([11, 201])('pages through %i skills and keeps both totals', async (total) => {
  catalog(total);
  render(panel());
  for (let offset = 0; offset < total; offset += 10) {
    await screen.findByText('Skill ' + (offset + 1));
    expect(listSkills.mock.lastCall?.[0].pagination).toEqual({ limit: 10, offset });
    expect(screen.getAllByRole('listitem')).toHaveLength(Math.min(10, total - offset));
    expect(
      screen.getByText(i18n.t('skills.subtitle.global', { count: total })),
    ).toBeInTheDocument();
    expect(screen.getByText(i18n.t('skills.count', { count: total }))).toBeInTheDocument();
    if (offset === 0) expect(prev()).toHaveClass('is-disabled');
    if (offset + 10 < total) fireEvent.click(next());
  }
  expect(next()).toHaveClass('is-disabled');
  fireEvent.click(prev());
  await screen.findByText('Skill ' + (total - 10));
  expect(listAssets).toHaveBeenCalledTimes(1);
});

it('keeps team assets unpaginated and resets the agent page on return', async () => {
  render(panel());
  await screen.findByText('Skill 1');
  fireEvent.click(next());
  await screen.findByText('Skill 11');
  fireEvent.click(screen.getByText(i18n.t('skills.scope.team')));
  await screen.findByText(i18n.t('skills.count', { count: 0 }));
  expect(next()).toBeNull();
  expect(listSkills).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText(i18n.t('skills.scope.fixed')));
  await screen.findByText('Skill 1');
  expect(prev()).toHaveClass('is-disabled');
});

it('starts a new team on page one even if the agent ID is reused', async () => {
  const view = render(panel());
  await screen.findByText('Skill 1');
  fireEvent.click(next());
  await screen.findByText('Skill 11');
  team.activeTeamId = 'team-b';
  view.rerender(panel());
  await screen.findByText('Skill 1');
  expect(listSkills.mock.lastCall?.[0]).toMatchObject({
    team_id: 'team-b',
    pagination: { limit: 10, offset: 0 },
  });
});

it('ignores a late page from the previous agent', async () => {
  const { result } = renderHook(useSkillsPanel);
  await waitFor(() => expect(result.current.total).toBe(11));
  let resolvePage!: (value: unknown) => void;
  listSkills.mockReturnValueOnce(
    new Promise((resolve) => {
      resolvePage = resolve;
    }),
  );
  act(() => result.current.setPage(2));
  catalog(5);
  act(() => result.current.setSelectedAgent('b'));
  await waitFor(() => expect(result.current.total).toBe(5));
  expect(listSkills.mock.lastCall?.[0]).toMatchObject({
    filters: { owner_agent_id: 'b' },
    pagination: { limit: 10, offset: 0 },
  });
  await act(async () => resolvePage({ total: 11, items: [] }));
  expect(result.current.total).toBe(5);
  expect(result.current.skills).toHaveLength(5);
});

it('returns to the last valid page after deleting its only skill', async () => {
  const { result } = renderHook(useSkillsPanel);
  await waitFor(() => expect(result.current.total).toBe(11));
  act(() => result.current.setPage(2));
  await waitFor(() => expect(result.current.skills[0]?.name).toBe('Skill 11'));
  expect(result.current.visibilityMap['11']).toBe('team');
  catalog(10);
  await act(() => result.current.handleDelete(result.current.skills[0]));
  await waitFor(() => expect(result.current.skills).toHaveLength(10));
  expect(result.current.page).toBe(1);
  expect(result.current.total).toBe(10);
  expect(listAssets).toHaveBeenCalledTimes(2);
});
