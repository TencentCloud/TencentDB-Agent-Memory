/**
 * useUserNames — user_id → 用户名 的批量解析。
 *
 * 为什么不直接用 `useDisplayNameResolver`：它在渲染期对每个未命中的 id 单独发
 * 一次 `user/get`（本页 distinct_users 实测 29，且 trace / usage / raw 三张表都带
 * user_id），会打出数十个并发请求。这里改为一次 `user/list({ user_ids })` 批量拉取。
 *
 * 契约约束（已核对内核 `v3-meta-schemas.ts:userListSchema`）：
 *   - `user_ids` 上限 **100**，超过直接 400 → 故按 100 分批
 *   - 省略 `team_id` 时要求调用方是 system_admin（见 metadata-service
 *     `listUsersForCaller`：非 system_admin 抛 missing_team_id）。可观测页面本身
 *     admin-only，条件满足
 *   - Panel 代理层对 `user/list` 会执行 hideKnowledgeServiceUser 过滤，内部计费
 *     账号查不到 → 回退显示原始 id（预期行为，不视为错误）
 *
 * 解析结果会回灌 `seedDisplayNameCache`，供其他页面共享同一份缓存。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usersApi } from '@/lib/api/users';
import { seedDisplayNameCache } from '@/services/user-profile-store';

/** 内核 userListSchema 的 user_ids 上限。 */
const USER_IDS_BATCH_MAX = 100;
const RETRY_BASE_MS = 1500;
const RETRY_MAX_MS = 15_000;

export function useUserNames(userIds: Array<string | null | undefined>): (id: string) => string {
  const [names, setNames] = useState<Record<string, string>>({});
  // 只记录成功查过的 id（包括确认不存在的隐藏账号）；失败批次保持可重试。
  const settledRef = useRef(new Set<string>());

  // 将数组归约为内容键；调用方每次传入新数组也不会重复拉取。
  const idsKey = useMemo(() => {
    const unique = new Set<string>();
    for (const id of userIds) if (id) unique.add(id);
    return JSON.stringify([...unique].sort());
  }, [userIds]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failedAttempts = 0;

    const scheduleRetry = (ids: string[]) => {
      if (cancelled || ids.length === 0) return;
      failedAttempts += 1;
      const delayMs = Math.min(RETRY_BASE_MS * 2 ** Math.min(failedAttempts - 1, 10), RETRY_MAX_MS);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (!cancelled) void load(ids);
      }, delayMs);
    };

    const load = async (candidateIds: string[]) => {
      const ids = candidateIds.filter((id) => !settledRef.current.has(id));
      if (ids.length === 0) return;

      try {
        for (let i = 0; i < ids.length; i += USER_IDS_BATCH_MAX) {
          const batch = ids.slice(i, i + USER_IDS_BATCH_MAX);
          const users = await usersApi.list({ user_ids: batch });
          if (cancelled) return;

          const requested = new Set(batch);
          const resolved: Record<string, string> = {};
          for (const u of users) {
            const name = u.display_name?.trim() || u.username?.trim() || '';
            if (requested.has(u.user_id) && name) resolved[u.user_id] = name;
          }
          batch.forEach((id) => settledRef.current.add(id));
          failedAttempts = 0;

          const entries = Object.entries(resolved);
          if (entries.length > 0) {
            setNames((prev) => ({ ...prev, ...resolved }));
            seedDisplayNameCache(entries.map(([user_id, username]) => ({ user_id, username })));
          }
        }
      } catch {
        if (cancelled) return;
        scheduleRetry(ids.filter((id) => !settledRef.current.has(id)));
      }
    };

    const requestedIds = JSON.parse(idsKey) as string[];
    if (requestedIds.length > 0) void load(requestedIds);

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [idsKey]);

  return useCallback((id: string) => (id ? (names[id] ?? id) : ''), [names]);
}
