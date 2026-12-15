/**
 * Skill 列表分页的纯逻辑。
 *
 * Agent 资产（fixed tab）每次只向 skill/list 取一页，页码 → offset 的换算和
 * total → 页数的换算集中在这里，避免把边界判断散在 hook 与组件里。
 * 团队资产（team tab）一次取全，不使用本模块。
 */

/** Agent 资产每页条数（issue #2106 约定）。 */
export const SKILL_PAGE_SIZE = 10;

/** 页码（1 起）对应的分页 offset。 */
export function skillPageOffset(page: number, pageSize: number = SKILL_PAGE_SIZE): number {
  const safePage = Math.max(1, Math.trunc(page) || 1);
  return (safePage - 1) * pageSize;
}

/** total 对应的总页数；0 条时仍为 1 页，便于页面停留而不是显示 0 页。 */
export function skillPageCount(total: number, pageSize: number = SKILL_PAGE_SIZE): number {
  const safeTotal = Math.max(0, Math.trunc(total) || 0);
  return Math.max(1, Math.ceil(safeTotal / pageSize));
}

/**
 * 列表上下文（团队 / tab / agent）变化后回到第 1 页。
 *
 * 用 key 而不是 effect 重置：上下文变化的那一次渲染直接得到 page=1，
 * 不会先用旧页码多打一次请求。返回当前生效页码。
 */
export function resolveSkillPage(page: { key: string; page: number }, currentKey: string): number {
  return page.key === currentKey ? Math.max(1, Math.trunc(page.page) || 1) : 1;
}

/**
 * 上下文变化后同步持久化分页状态为新 key 与第 1 页。
 *
 * 否则在 A（第 3 页）→ B → A 不翻页直接切回时，仍停留在状态里的 A 记录会被再次命中。
 */
export function syncSkillPagerState(
  stored: { key: string; page: number },
  currentKey: string,
): { key: string; page: number } {
  return stored.key === currentKey ? stored : { key: currentKey, page: 1 };
}
