/**
 * useCodeSources —— Code 资产页的全部状态与数据逻辑。
 * 组件层只保留 JSX 渲染，状态 / 数据逻辑集中在此。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  knowledgeApi,
  type CodeGraphDetail,
  type SourceProviderMeta,
} from '@/lib/api/knowledge-api';
import {
  applyPollOutcome,
  createPoller,
  mergeTrackedSources,
  pollableItems,
  pollOnce,
  reconcileTracked,
} from '@/lib/codeGraphPolling';
import { useTeams, useAgents } from '@/services';
import { usePageActive } from '@/lib/page-active';
import { readAuth } from '@/components/LoginGate';
import { tea } from '@/lib/tea-bridge';
import { isValidGitUrl, isSshGitUrl, formatRepoName, SSH_SOURCE_ID, type ScopeTab, type StatusFilter, type SubView, type ViewMode } from '../constants/code-constants';

export function useCodeSources(teamId: string | null) {
  const { t } = useTranslation();
  // 多标签页保活：页面被切走后仍常驻 DOM，8s 图谱轮询必须停。
  const pageActive = usePageActive();
  const [sources, setSources] = useState<CodeGraphDetail[]>([]);
  const [loading, setLoading] = useState(false);
  // 默认展示 Agent 资产（fixed），避免用户误以为自己的资产在「团队资产」里
  const [scopeTab, setScopeTab] = useState<ScopeTab>('fixed');
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [viewMode, setViewMode] = useState<ViewMode>('card');
  const [inFlight, setInFlight] = useState<CodeGraphDetail[]>([]);

  // Detail view state
  const [subView, setSubView] = useState<SubView>('list');
  const [selectedCgId, setSelectedCgId] = useState('');

  // Register dialog state
  const [showRegister, setShowRegister] = useState(false);
  const [formRepo, setFormRepo] = useState('');
  const [formBranch, setFormBranch] = useState('main');
  const [submitting, setSubmitting] = useState(false);

  // 外部来源（如工蜂）：'' = 公开仓
  const [formSourceType, setFormSourceType] = useState('');
  const [sourceProviders, setSourceProviders] = useState<SourceProviderMeta[]>([]);
  /**
   * 弹窗内临时填写的凭据字段值（按 provider.form_fields 动态存）；
   * 仅内存，提交后立即清空，绝不落 localStorage。
   * key = 字段 name（`secret` / `username` / 未来其它）。
   */
  const [formCredential, setFormCredential] = useState<Record<string, string>>({});
  const setCredentialField = (name: string, value: string) =>
    setFormCredential((prev) => ({ ...prev, [name]: value }));

  // SSH 两段式注册：第 1 段拿到的公钥 + 是否展示公钥弹窗
  const [sshPublicKey, setSshPublicKey] = useState('');
  const [showSshKey, setShowSshKey] = useState(false);

  // Allocate-to-agent dialog state
  const [allocateTarget, setAllocateTarget] = useState<{
    cgId: string;
    repo: string;
    branch: string;
  } | null>(null);
  const [selectedCodeAsset, setSelectedCodeAsset] = useState<{
    cgId: string;
    repo: string;
    branch: string;
  } | null>(null);
  const { activeTeam } = useTeams();
  const activeTeamId = teamId;
  const auth = readAuth();
  const currentUser = auth?.user_id ?? '';
  // 固定资产 tab 只列自己 owner 的 agent（与 ChatMemory / Skills 面板一致，
  // 也符合文档 §4.2 权限规则：agent-fixed 只允许查看 caller 自己 owner 的 agent）。
  const { agents: allAgents } = useAgents(activeTeamId);
  const teamAgents = useMemo(
    () =>
      allAgents
        .filter((a) => a.owner_user_id === currentUser)
        .map((a) => ({ id: a.agent_id, name: a.name })),
    [allAgents, currentUser],
  );
  // fixed tab 下选中的 agent_id
  const [agentFilter, setAgentFilter] = useState<string>('');
  const [fixedBoundIds, setFixedBoundIds] = useState<Set<string>>(new Set());
  const agentFilterRef = useRef(agentFilter);
  agentFilterRef.current = agentFilter;

  useEffect(() => {
    if (teamAgents.length === 0) {
      setAgentFilter('');
      return;
    }
    if (!agentFilter || !teamAgents.some((a) => a.id === agentFilter)) {
      setAgentFilter(teamAgents[0].id);
    }
  }, [teamAgents, agentFilter]);

  // CodeSourcesPanel 按 teamId 重挂载，单实例生命周期内 teamId 恒定；
  // 卸载（含切换团队）后 aliveRef 置 false，所有在途请求统一停止写回与发新请求。
  const aliveRef = useRef(true);
  // registerMeta 失败后的冷却窗口（8s）：避免 fetchSources 返回 ready+unregistered
  // 时立即重新入队触发 poller.start() 紧循环。切页隐藏时清理定时器并暂存待重试 ID，
  // 切回前台时恢复一次 fetchSources；卸载（含切团队）或删除图谱时一并清理。
  const failedMetaIdsRef = useRef<Set<string>>(new Set());
  const failedMetaTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const pendingMetaRetryIdsRef = useRef<Set<string>>(new Set());
  const pageActiveRef = useRef(pageActive);
  pageActiveRef.current = pageActive;

  const clearFailedMetaCooldown = useCallback((codeGraphId: string) => {
    const timer = failedMetaTimersRef.current.get(codeGraphId);
    if (timer !== undefined) {
      clearTimeout(timer);
      failedMetaTimersRef.current.delete(codeGraphId);
    }
    failedMetaIdsRef.current.delete(codeGraphId);
    pendingMetaRetryIdsRef.current.delete(codeGraphId);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const timers = failedMetaTimersRef.current;
    const failedIds = failedMetaIdsRef.current;
    const pendingRetryIds = pendingMetaRetryIdsRef.current;
    return () => {
      aliveRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      failedIds.clear();
      pendingRetryIds.clear();
    };
  }, []);

  // 请求序号防竞态：快速切换 tab 或 agent 时，先发的请求可能后返回，
  // 每次 fetch 递增序号，响应回来时校验序号与当前选中目标。
  const fetchSeqRef = useRef(0);
  const fixedSeqRef = useRef(0);

  const fetchFixedBindings = useCallback(async (overrideAgentId?: string) => {
    if (!aliveRef.current) return;
    const seq = ++fixedSeqRef.current;
    const targetAgentId = overrideAgentId ?? agentFilterRef.current;
    if (!targetAgentId || !activeTeamId) {
      setFixedBoundIds(new Set());
      return;
    }
    try {
      const items = await knowledgeApi.code.agentFixed(targetAgentId);
      if (!aliveRef.current || seq !== fixedSeqRef.current || agentFilterRef.current !== targetAgentId) return;
      setFixedBoundIds(new Set(items.map((it) => it.knowledge_id)));
    } catch (e: unknown) {
      if (!aliveRef.current || seq !== fixedSeqRef.current || agentFilterRef.current !== targetAgentId) return;
      tea.notify.error((e instanceof Error ? e.message : String(e)) || t('code.notify.loadFixedFailed'));
      setFixedBoundIds(new Set());
    }
  }, [activeTeamId, t]);

  useEffect(() => {
    if (scopeTab === 'fixed') void fetchFixedBindings(agentFilter);
  }, [scopeTab, agentFilter, fetchFixedBindings]);

  const displaySources = useMemo(
    () => mergeTrackedSources(sources, inFlight),
    [sources, inFlight],
  );

  const scopeSources = useMemo(() => {
    if (scopeTab === 'team') return displaySources;
    if (scopeTab === 'fixed') {
      if (!agentFilter) return [];
      return displaySources.filter(
        (source) => source.code_graph_id && fixedBoundIds.has(source.code_graph_id),
      );
    }
    return displaySources;
  }, [displaySources, scopeTab, agentFilter, fixedBoundIds]);

  // 统计只跟随当前资产范围，避免搜索或状态筛选让概览数据失真。
  const stats = useMemo(
    () => ({
      total: scopeSources.length,
      ready: scopeSources.filter((source) => source.status === 'ready').length,
      processing: scopeSources.filter(
        (source) => source.status === 'pending' || source.status === 'processing',
      ).length,
      totalFiles: scopeSources.reduce((total, source) => total + (source.stats?.files ?? 0), 0),
    }),
    [scopeSources],
  );

  const filteredSources = useMemo(() => {
    const normalizedKeyword = keyword.trim().toLowerCase();
    return scopeSources.filter((source) => {
      const isProcessing = source.status === 'pending' || source.status === 'processing';
      const isError = source.status === 'failed' || source.status === 'missing';
      if (statusFilter === 'ready' && source.status !== 'ready') return false;
      if (statusFilter === 'processing' && !isProcessing) return false;
      if (statusFilter === 'error' && !isError) return false;
      if (!normalizedKeyword) return true;
      return [
        source.repo_name,
        source.repo_url,
        source.branch,
        source.code_graph_id,
        source.owner_user_id ?? '',
        source.commit_hash ?? '',
      ].some((value) => value.toLowerCase().includes(normalizedKeyword));
    });
  }, [scopeSources, keyword, statusFilter]);

  // Detail: search & explore
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState('');
  const [exploreQuery, setExploreQuery] = useState('');
  const [exploring, setExploring] = useState(false);
  const [exploreResult, setExploreResult] = useState('');

  const fetchSources = useCallback(async () => {
    if (!aliveRef.current) return;
    if (!activeTeamId) {
      setSources([]);
      setLoading(false);
      return;
    }
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    setSources([]);
    try {
      // 资产统一为团队维度（visibility=team），无 private/我的资产概念。
      // fixed tab 也是拿全量 team 资产，再按 fixedBoundIds 过滤。
      const data = await knowledgeApi.code.teamAssets(activeTeamId);
      if (!aliveRef.current || seq !== fetchSeqRef.current) return;
      const list = Array.isArray(data) ? data : [];
      setSources(list);
      // 既清理已就绪登记的旧失败快照，也在切回原团队后从服务端恢复进行中或未登记图谱的轮询跟踪。
      setInFlight((prev) => reconcileTracked(prev, list, currentUser, failedMetaIdsRef.current));
    } catch (e: unknown) {
      if (!aliveRef.current || seq !== fetchSeqRef.current) return;
      tea.notify.error(e);
      setSources([]);
    } finally {
      if (aliveRef.current && seq === fetchSeqRef.current) setLoading(false);
    }
  }, [activeTeamId, currentUser]);

  // 触发 fetchSources：依赖原始参数 + fetchSources，并用 key 去重防止短时间内重复触发。
  const fetchKeyRef = useRef<string>('');
  useEffect(() => {
    const key = `${activeTeamId}|${scopeTab}`;
    if (fetchKeyRef.current === key) return;
    fetchKeyRef.current = key;
    void fetchSources();
  }, [activeTeamId, scopeTab, fetchSources]);

  // 切页隐藏时清理挂起的 8s 重试定时器并记入延迟恢复集合；切回前台时触发一次恢复重试。
  useEffect(() => {
    if (!pageActive) {
      for (const [cgId, timer] of failedMetaTimersRef.current) {
        clearTimeout(timer);
        pendingMetaRetryIdsRef.current.add(cgId);
      }
      failedMetaTimersRef.current.clear();
      failedMetaIdsRef.current.clear();
      return;
    }
    if (pendingMetaRetryIdsRef.current.size > 0) {
      pendingMetaRetryIdsRef.current.clear();
      void fetchSources();
    }
  }, [pageActive, fetchSources]);

  // inFlight 的 ref 镜像：poll 闭包通过 ref 读取最新值，
  // 避免把 inFlight 放进 effect 依赖——否则每次 setInFlight（即使内容不变、
  // 只是数组引用变了）都会重新触发 effect → 立即 poll → 又 setInFlight → 死循环。
  const inFlightRef = useRef<CodeGraphDetail[]>([]);
  inFlightRef.current = inFlight;
  // 只有还存在需要轮询的条目时才启动定时器：全是失败终态（failed / missing）时，
  // 不再每 8 秒发一次注定没有变化的请求（issue #1937）。
  const hasPollable = useMemo(() => pollableItems(inFlight).length > 0, [inFlight]);

  useEffect(() => {
    // 隐藏页不排定时器：多标签页保活后本页仍挂载，但用户看不到图谱进度，
    // 后台每 8s 轮询是纯浪费。切回来时 pageActive 变化会重新 start。
    if (!activeTeamId || !hasPollable || !pageActive) return;
    let cancelled = false;
    const isCancelled = () => cancelled || !aliveRef.current;
    const poll = async () => {
      const outcome = await pollOnce(pollableItems(inFlightRef.current), {
        get: (codeGraphId) => knowledgeApi.code.get(codeGraphId),
        isCancelled,
        onReady: async (detail) => {
          if (isCancelled()) return;
          let registerFailed = false;
          try {
            await knowledgeApi.code.registerMeta(activeTeamId, detail.code_graph_id);
          } catch (e: unknown) {
            if (isCancelled()) return;
            // 幂等：asset 已存在 / 409 → 忽略；其它真错报出来便于排查
            // （callback S2S 是主力，这里只是兜底，但失败要可见）
            const msg = e instanceof Error ? e.message : String(e);
            if (!/already|exist|409|registered|ok/i.test(msg)) {
              registerFailed = true;
              tea.notify.error(t('code.notify.metaFailed', { msg }));
            }
          }
          if (isCancelled()) return;
          if (registerFailed) {
            const cgId = detail.code_graph_id;
            clearFailedMetaCooldown(cgId);
            if (!pageActiveRef.current) {
              pendingMetaRetryIdsRef.current.add(cgId);
              return;
            }
            failedMetaIdsRef.current.add(cgId);
            const timer = setTimeout(() => {
              failedMetaTimersRef.current.delete(cgId);
              failedMetaIdsRef.current.delete(cgId);
              if (!aliveRef.current) return;
              if (!pageActiveRef.current) {
                pendingMetaRetryIdsRef.current.add(cgId);
                return;
              }
              void fetchSources();
            }, 8000);
            failedMetaTimersRef.current.set(cgId, timer);
            return;
          }
          clearFailedMetaCooldown(detail.code_graph_id);
          void fetchSources();
        },
      });
      if (isCancelled()) return;
      if (outcome.remove.length > 0 || outcome.updates.length > 0) {
        setInFlight((prev) => applyPollOutcome(prev, outcome));
      }
    };
    const poller = createPoller({ intervalMs: 8000, run: poll });
    poller.start();
    return () => {
      cancelled = true;
      poller.stop();
    };
  }, [hasPollable, activeTeamId, fetchSources, clearFailedMetaCooldown, t, pageActive]);

  async function handleUnbindCode(codeGraphId: string) {
    const targetAgentId = agentFilterRef.current;
    if (!targetAgentId || !activeTeamId) return;
    const ok = await tea.confirm({
      message: t('code.confirm.unbind'),
      description: t('code.confirm.unbind.desc'),
      okText: t('code.confirm.unbind.ok'),
    });
    if (!ok || !aliveRef.current) return;
    try {
      await knowledgeApi.code.unbind(codeGraphId, targetAgentId);
      if (!aliveRef.current) return;
      tea.notify.success(t('code.notify.unbound'));
      if (selectedCodeAsset?.cgId === codeGraphId) setSelectedCodeAsset(null);
      await fetchFixedBindings();
      if (!aliveRef.current) return;
      await fetchSources();
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      tea.notify.error((e instanceof Error ? e.message : String(e)) || t('code.notify.unbindFailed'));
    }
  }

  async function handleAllocateCode(codeGraphId: string, agentId: string) {
    if (!activeTeamId) throw new Error(t('code.notify.selectTeam'));
    await knowledgeApi.code.allocate(activeTeamId, codeGraphId, agentId);
    if (!aliveRef.current) return;
    tea.notify.success(t('code.notify.allocated'));
    await fetchSources();
    if (!aliveRef.current) return;
    if (scopeTab === 'fixed') await fetchFixedBindings();
  }

  /**
   * 打开注册弹窗时加载来源清单。失败静默降级（表单退化为仅公开仓）。
   *
   * 不再查"当前用户已配置的来源"——凭据挂在**资源**上，注册前无 resource_id，
   * 该概念已不成立；注册后如果失败，用户可在列表页对具体资源重新配置。
   */
  const openRegister = useCallback(async () => {
    setShowRegister(true);
    // 每次打开注册弹窗都清掉上一次的 SSH 公钥态，避免残留旧公钥误导用户。
    setShowSshKey(false);
    setSshPublicKey('');
    if (!activeTeamId) return;
    try {
      const providers = await knowledgeApi.source.providers(activeTeamId);
      if (!aliveRef.current) return;
      setSourceProviders(providers);
    } catch {
      if (!aliveRef.current) return;
      setSourceProviders([]);
    }
  }, [activeTeamId]);

  /**
   * 注册 = 两段式（仅 SSH 仓库需要两段）：
   *
   *   第 1 段 ensureSshKey：向后端取（必要时生成）该用户的公钥，弹窗展示给用户，
   *                        用户去 Git 平台配好后再进入第 2 段。
   *   第 2 段 submitCreate：真正 create 建图。
   *
   * 这样设计的原因：若一步到位直接 create，用户此刻还没配公钥，
   * clone 必定失败并在列表里留一条 failed 记录，体验很差。
   */
  const ensureSshKey = async (): Promise<void> => {
    if (!activeTeamId) return;
    setSubmitting(true);
    try {
      const info = await knowledgeApi.code.sshKeyEnsure(activeTeamId);
      if (!aliveRef.current) return;
      setSshPublicKey(info.public_key);
      setShowSshKey(true);
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      tea.notify.error(e);
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  const submitCreate = async (): Promise<void> => {
    const repo = formRepo.trim();
    if (!repo || !formBranch.trim() || !activeTeamId) return;
    if (!isValidGitUrl(repo)) {
      tea.notify.error(t('code.register.invalidUrl'));
      return;
    }
    const isSsh = isSshGitUrl(repo);
    // 私有仓（HTTPS 平台）：按 provider.form_fields 校验必填字段。
    // SSH 来源 form_fields 为空数组 → 天然跳过令牌校验。
    const provider = sourceProviders.find((p) => p.id === formSourceType);
    if (provider && !isSsh) {
      for (const f of provider.form_fields) {
        if (f.required && !(formCredential[f.name] ?? '').trim()) {
          tea.notify.error(t('code.register.tokenRequired'));
          return;
        }
      }
    }
    setSubmitting(true);
    try {
      // 私有仓：create 时把凭据一并传过去，KS 在入队建图前先落凭据，
      // 避免「create 立即 clone、凭据尚未写入」的时序窗口（否则私有仓必 401）。
      // SSH 来源不传 secret（后端对该 provider 也不要求），只传 provider_id 表明走 SSH。
      const secret = (formCredential.secret ?? '').trim();
      const username = (formCredential.username ?? '').trim();
      const detail = await knowledgeApi.code.create({
        teamId: activeTeamId,
        repoUrl: repo,
        branch: formBranch.trim(),
        repoName: repo,
        ...(isSsh
          ? { providerId: SSH_SOURCE_ID }
          : provider && secret
            ? {
                providerId: formSourceType,
                secret,
                ...(username ? { username } : {}),
              }
            : {}),
      });
      if (!aliveRef.current) return;

      setShowRegister(false);
      setShowSshKey(false);
      setSshPublicKey('');
      setFormRepo('');
      setFormBranch('main');
      setFormSourceType('');
      setFormCredential({});
      setScopeTab('team');
      setInFlight((prev) => [
        ...prev.filter((x) => x.code_graph_id !== detail.code_graph_id),
        detail,
      ]);
      tea.notify.info(t('code.notify.registered'));
      fetchSources();
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      tea.notify.error(e);
    } finally {
      if (aliveRef.current) setSubmitting(false);
    }
  };

  const handleRegister = async () => {
    const repo = formRepo.trim();
    if (!repo || !formBranch.trim() || !activeTeamId) return;
    if (!isValidGitUrl(repo)) {
      tea.notify.error(t('code.register.invalidUrl'));
      return;
    }
    // SSH 仓库：先取公钥给用户去平台配置，用户点「已配置，继续」后才真正建图。
    if (isSshGitUrl(repo)) {
      await ensureSshKey();
      return;
    }
    await submitCreate();
  };

  const handleSync = async (cgId: string) => {
    if (!activeTeamId) return;
    try {
      await knowledgeApi.code.sync(cgId);
      if (!aliveRef.current) return;
      // sync 是异步的，202 只代表已入队。这里把该仓库放回 inFlight（与 handleRegister 对齐），
      // 交给上面的 GET 轮询直到 status 回到 ready；否则只会拉一次 teamAssets 快照，
      // 详情头会永远停在那一刻的「构建中」。
      const current =
        sources.find((s) => s.code_graph_id === cgId) ??
        inFlightRef.current.find((x) => x.code_graph_id === cgId);
      if (current) {
        setInFlight((prev) => [
          ...prev.filter((x) => x.code_graph_id !== cgId),
          { ...current, status: 'processing' },
        ]);
      }
      void fetchSources();
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      tea.notify.error(e);
    }
  };

  const handleDelete = async (cgId: string) => {
    const source = sources.find((s) => s.code_graph_id === cgId);
    if (!source || !activeTeamId) return;
    const ok = await tea.confirm({
      message: t('code.confirm.delete', {
        name: formatRepoName(source.repo_name, source.repo_url),
        branch: source.branch,
      }),
      okText: t('code.action.delete'),
    });
    if (!ok || !aliveRef.current) return;
    try {
      await knowledgeApi.code.delete(cgId);
      if (!aliveRef.current) return;
      // 乐观更新：立即从本地列表移除。后端删除是最终一致的，删除刚成功时再拉 teamAssets
      // 可能仍返回该仓库，导致列表不变、需手动刷新页面才消失。这里先本地摘除，
      // fetchSources 仅作兜底对齐。
      clearFailedMetaCooldown(cgId);
      setSources((prev) => prev.filter((x) => x.code_graph_id !== cgId));
      setInFlight((prev) => prev.filter((x) => x.code_graph_id !== cgId));
      if (selectedCodeAsset?.cgId === cgId) setSelectedCodeAsset(null);
      if (selectedCgId === cgId) setSubView('list');
      tea.notify.success(t('code.notify.deleted'));
      fetchSources();
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      tea.notify.error(e);
    }
  };

  const openDetail = (cgId: string) => {
    setSelectedCgId(cgId);
    setSearchQuery('');
    setSearchResult('');
    setExploreQuery('');
    setExploreResult('');
    setSubView('detail');
  };

  const handleSearch = async () => {
    if (!searchQuery.trim() || !activeTeamId) return;
    setSearching(true);
    setSearchResult('');
    try {
      const res = await knowledgeApi.code.search({ codeGraphId: selectedCgId, query: searchQuery, kind: 'any', limit: 20 });
      if (!aliveRef.current) return;
      setSearchResult(res?.text || JSON.stringify(res, null, 2));
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      setSearchResult('');
      tea.notify.error(e);
    } finally {
      if (aliveRef.current) setSearching(false);
    }
  };

  const handleExplore = async () => {
    if (!exploreQuery.trim() || !activeTeamId) return;
    setExploring(true);
    setExploreResult('');
    try {
      const res = await knowledgeApi.code.explore(selectedCgId, exploreQuery);
      if (!aliveRef.current) return;
      setExploreResult(res?.text || JSON.stringify(res, null, 2));
    } catch (e: unknown) {
      if (!aliveRef.current) return;
      setExploreResult('');
      tea.notify.error(e);
    } finally {
      if (aliveRef.current) setExploring(false);
    }
  };

  const selected = displaySources.find((source) => source.code_graph_id === selectedCgId);

  return {
    // context
    activeTeam,
    activeTeamId,
    currentUser,
    teamAgents,
    // list view
    sources,
    displaySources,
    loading,
    scopeTab,
    setScopeTab,
    keyword,
    setKeyword,
    statusFilter,
    setStatusFilter,
    viewMode,
    setViewMode,
    inFlight,
    setInFlight,
    subView,
    setSubView,
    selectedCgId,
    setSelectedCgId,
    // register
    showRegister,
    setShowRegister,
    formRepo,
    setFormRepo,
    formBranch,
    setFormBranch,
    submitting,
    setSubmitting,
    // 外部来源
    formSourceType,
    setFormSourceType,
    sourceProviders,
    formCredential,
    setCredentialField,
    setFormCredential,
    openRegister,
    // SSH 两段式
    sshPublicKey,
    setSshPublicKey,
    showSshKey,
    setShowSshKey,
    submitCreate,
    // allocate
    allocateTarget,
    setAllocateTarget,
    selectedCodeAsset,
    setSelectedCodeAsset,
    agentFilter,
    setAgentFilter,
    // detail
    searchQuery,
    setSearchQuery,
    searching,
    searchResult,
    setSearchResult,
    exploreQuery,
    setExploreQuery,
    exploring,
    exploreResult,
    setExploreResult,
    selected,
    // fetch & handlers
    fetchSources,
    fetchFixedBindings,
    handleAllocateCode,
    handleUnbindCode,
    handleRegister,
    handleSync,
    handleDelete,
    openDetail,
    handleSearch,
    handleExplore,
    // computed
    scopeSources,
    stats,
    filteredSources,
  };
}

export type CodeSourcesStore = ReturnType<typeof useCodeSources>;
