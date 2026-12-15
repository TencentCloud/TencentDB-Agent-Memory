import { describe, expect, it } from 'vitest';
import {
  SKILL_PAGE_SIZE,
  resolveSkillPage,
  skillPageCount,
  skillPageOffset,
  syncSkillPagerState,
} from '../../web/src/lib/skill-pager';

describe('skillPageOffset', () => {
  it('starts the first page at offset 0', () => {
    expect(skillPageOffset(1)).toBe(0);
  });

  it('advances by one page size per page', () => {
    expect(skillPageOffset(2)).toBe(SKILL_PAGE_SIZE);
    expect(skillPageOffset(3)).toBe(SKILL_PAGE_SIZE * 2);
  });

  it('treats out-of-range and malformed page numbers as page 1', () => {
    expect(skillPageOffset(0)).toBe(0);
    expect(skillPageOffset(-3)).toBe(0);
    expect(skillPageOffset(Number.NaN)).toBe(0);
  });

  it('honours an explicit page size', () => {
    expect(skillPageOffset(4, 25)).toBe(75);
  });
});

describe('skillPageCount', () => {
  it('keeps one page for an empty list', () => {
    expect(skillPageCount(0)).toBe(1);
  });

  it('rounds a partial last page up', () => {
    expect(skillPageCount(11)).toBe(2);
    expect(skillPageCount(201)).toBe(21);
  });

  it('does not add a page when the count divides evenly', () => {
    expect(skillPageCount(20)).toBe(2);
  });
});

describe('resolveSkillPage', () => {
  it('keeps the stored page while the context key is unchanged', () => {
    expect(resolveSkillPage({ key: 'team-a|agent-1', page: 3 }, 'team-a|agent-1')).toBe(3);
  });

  it('falls back to page 1 after the agent changes', () => {
    expect(resolveSkillPage({ key: 'team-a|agent-1', page: 3 }, 'team-a|agent-2')).toBe(1);
  });

  it('falls back to page 1 after the team changes', () => {
    expect(resolveSkillPage({ key: 'team-a|agent-1', page: 2 }, 'team-b|agent-1')).toBe(1);
  });

  it('never returns a page below 1', () => {
    expect(resolveSkillPage({ key: 'team-a|agent-1', page: 0 }, 'team-a|agent-1')).toBe(1);
  });

  it('resets stored state across an A (page 3) -> B -> A round trip', () => {
    let stored = syncSkillPagerState({ key: 'team-a|agent-1', page: 3 }, 'team-a|agent-2');
    expect(stored).toEqual({ key: 'team-a|agent-2', page: 1 });
    // Switching back to A without paging on B must stay on page 1 rather than restoring page 3.
    expect(resolveSkillPage(stored, 'team-a|agent-1')).toBe(1);
    stored = syncSkillPagerState(stored, 'team-a|agent-1');
    expect(stored).toEqual({ key: 'team-a|agent-1', page: 1 });
  });
});

describe('page window over a fixed catalogue', () => {
  // 11 个与 201 个 skill 是 issue #2106 的验收场景：用 offset/limit 把每一页
  // 映射回全量列表的下标区间，确认没有漏项、也没有跨页重复。
  const windowOf = (total: number, page: number) => {
    const offset = skillPageOffset(page);
    return Array.from({ length: total }, (_, i) => i).slice(offset, offset + SKILL_PAGE_SIZE);
  };

  it('covers 11 skills over two pages, the second page holding the last one', () => {
    expect(skillPageCount(11)).toBe(2);
    expect(windowOf(11, 1)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(windowOf(11, 2)).toEqual([10]);
  });

  it('reaches skill 201 on the last of 21 pages', () => {
    expect(skillPageCount(201)).toBe(21);
    const lastPage = windowOf(201, 21);
    expect(lastPage).toEqual([200]);
  });

  it('keeps every page at or below the page size and covers the whole catalogue', () => {
    const total = 201;
    const pages = Array.from({ length: skillPageCount(total) }, (_, i) => i + 1);
    const collected = pages.flatMap((page) => windowOf(total, page));
    expect(collected).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(pages.every((page) => windowOf(total, page).length <= SKILL_PAGE_SIZE)).toBe(true);
  });
});
