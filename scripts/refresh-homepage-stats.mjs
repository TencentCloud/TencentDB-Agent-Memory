#!/usr/bin/env node
/**
 * 定时刷新官网线上数据（gh-pages 分支根目录的 stats.json）。
 *
 * 由 .github/workflows/refresh-homepage-stats.yml 触发（schedule / 手动），
 * 运行在 GitHub Actions 环境，用内置 GITHUB_TOKEN 认证：
 *   1. 调 GitHub REST / GraphQL API 拉取仓库与社区数据；
 *   2. 生成与官网构建快照同构的 stats.json（含 community 块）；
 *   3. 通过 Contents API 更新 gh-pages 分支上的 stats.json。
 *
 * 前端 useLiveStats 在页面加载后请求同域 /stats.json，实现两次部署之间
 * 版本号与仓库数据的自动刷新；本脚本失败不影响线上站点（前端回退构建快照）。
 *
 * community 块的每一项都做了容错：单个数据源失败时沿用线上 stats.json 里的
 * 旧值，不让整个刷新任务失败，也不写入 0 造成页面数字跳变。
 *
 * 本地调试：GITHUB_TOKEN=xxx node scripts/refresh-homepage-stats.mjs --dry-run
 */
import { argv, env, exit } from 'node:process';

const DRY_RUN = argv.includes('--dry-run');
const REPO = env.STATS_REPO || 'TencentCloud/TencentDB-Agent-Memory';
const BRANCH = env.STATS_BRANCH || 'gh-pages';
const SOURCE_BRANCH = env.STATS_SOURCE_BRANCH || 'feat/server_team';
const TOKEN = env.GITHUB_TOKEN;
const API = 'https://api.github.com';
const GRAPHQL = `${API}/graphql`;

// agents/ 目录下不是「客户端接入页」的目录（资产/脚本类），统计 Agent 数时排除。
const NON_AGENT_DIRS = new Set(['skills']);
// 部分官方客户端不在 agents/ 目录：Pi 由 MemoryCore/pi-plugin 扩展提供，
// 且在 MemoryProxy/src/agent-adapters/ 有专用适配器。按路径存在性单独计入。
const EXTRA_AGENT_PATHS = [
  { name: 'pi', path: 'MemoryCore/pi-plugin/README.md' },
];

if (!TOKEN) {
  console.error('缺少 GITHUB_TOKEN 环境变量');
  exit(1);
}

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'homepage-stats-refresher',
};

async function api(path) {
  const res = await fetch(`${API}${path}`, { headers });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return res.json();
}

/** 可选数据源：失败返回 null，由调用方决定沿用旧值。 */
async function optional(label, fn) {
  try {
    const value = await fn();
    if (value === null || value === undefined) throw new Error('空结果');
    return value;
  } catch (error) {
    console.warn(`! ${label} 获取失败，沿用旧值：${error.message}`);
    return null;
  }
}

async function graphql(query, variables = {}) {
  const res = await fetch(GRAPHQL, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GraphQL -> HTTP ${res.status}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data;
}

/** 26700 -> "26.7k"，与官网 sync-site-data.mjs 保持一致。 */
function formatCount(value) {
  const n = Number(value) || 0;
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(1)}k`;
}

/**
 * 社区数据：贡献者 / 提交数 / 讨论数 / Agent 接入数 / 开放 Issue / 开放 PR。
 * 优先 GraphQL 一次取讨论、Issue、PR；失败时逐项回退到 REST。
 */
async function buildCommunity(previous) {
  const prev = previous || {};
  const [owner, name] = REPO.split('/');

  const gql = await optional('社区 GraphQL 汇总', async () => {
    const data = await graphql(
      `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          issues(states: OPEN) { totalCount }
          pullRequests(states: OPEN) { totalCount }
          discussions { totalCount }
        }
      }`,
      { owner, name },
    );
    const r = data?.repository;
    if (!r) throw new Error('repository 为空');
    return {
      discussions: r.discussions?.totalCount,
      openIssues: r.issues?.totalCount,
      openPulls: r.pullRequests?.totalCount,
    };
  });

  const contributors = await optional('贡献者列表', async () => {
    const list = await api(`/repos/${REPO}/contributors?per_page=100&anon=0`);
    if (!Array.isArray(list)) throw new Error('返回不是数组');
    return {
      contributors: list.length,
      commits: list.reduce((sum, item) => sum + (Number(item.contributions) || 0), 0),
    };
  });

  const agents = await optional('Agent 接入目录', async () => {
    const list = await api(`/repos/${REPO}/contents/agents?ref=${SOURCE_BRANCH}`);
    if (!Array.isArray(list)) throw new Error('返回不是数组');
    const dirs = list
      .filter((item) => item.type === 'dir' && !NON_AGENT_DIRS.has(item.name))
      .map((item) => item.name);
    // 目录外的官方客户端（如 Pi 扩展）逐个探测路径是否存在
    const extras = [];
    for (const extra of EXTRA_AGENT_PATHS) {
      const found = await optional(`${extra.name} 扩展路径`, () =>
        api(`/repos/${REPO}/contents/${extra.path}?ref=${SOURCE_BRANCH}`).then((r) => (r?.name ? true : null)),
      );
      if (found) extras.push(extra.name);
    }
    return { agents: dirs.length + extras.length, agentDirs: dirs, extraAgents: extras };
  });

  // GraphQL 失败时用 REST search 兜底（search 有独立限流，失败则沿用旧值）
  let issuesFallback = null;
  if (!gql) {
    issuesFallback = await optional('Issue / PR 搜索兜底', async () => {
      const [issues, pulls] = await Promise.all([
        api(`/search/issues?q=repo:${REPO}+is:issue+is:open&per_page=1`),
        api(`/search/issues?q=repo:${REPO}+is:pr+is:open&per_page=1`),
      ]);
      return { openIssues: issues.total_count, openPulls: pulls.total_count };
    });
  }
  const counts = gql || issuesFallback || {};

  const pick = (key, fallback) => {
    const v = counts[key] ?? contributors?.[key] ?? agents?.[key];
    return Number.isFinite(Number(v)) && v !== null && v !== undefined ? Number(v) : (prev[key] ?? fallback);
  };

  return {
    generatedAt: new Date().toISOString(),
    repository: REPO,
    contributors: pick('contributors', 0),
    commits: pick('commits', 0),
    discussions: pick('discussions', 0),
    agents: pick('agents', 0),
    openIssues: pick('openIssues', 0),
    openPulls: pick('openPulls', 0),
    agentDirs: agents?.agentDirs ?? prev.agentDirs ?? [],
    extraAgents: agents?.extraAgents ?? prev.extraAgents ?? [],
    agentNote: (agents?.extraAgents ?? prev.extraAgents ?? []).length
      ? `${(agents?.extraAgents ?? prev.extraAgents ?? []).join('、')} 由独立扩展提供，不在 agents/ 目录，单独计入接入数。`
      : '',
  };
}

async function buildStats(previousCommunity) {
  const [meta, releases, tags, latest] = await Promise.all([
    api(`/repos/${REPO}`),
    api(`/repos/${REPO}/releases?per_page=100`),
    api(`/repos/${REPO}/tags?per_page=100`),
    api(`/repos/${REPO}/releases/latest`).catch(() => null),
  ]);

  const stableReleases = releases.filter((item) => !item.prerelease && !item.draft);
  const version = latest?.tag_name || releases[0]?.tag_name || tags[0]?.name || '';
  if (!version) throw new Error('没有取到任何 release/tag，跳过更新');

  const community = await buildCommunity(previousCommunity);
  community.releasesCount = stableReleases.length;
  community.releasesTotal = releases.length;

  return {
    generatedAt: new Date().toISOString(),
    repository: REPO,
    latestRelease: version,
    latestReleasePublishedAt: latest?.published_at || releases[0]?.published_at || '',
    latestTag: tags[0]?.name || version,
    releasesCount: stableReleases.length,
    releasesTotal: releases.length,
    stars: meta.stargazers_count ?? 0,
    starsLabel: formatCount(meta.stargazers_count),
    forks: meta.forks_count ?? 0,
    forksLabel: formatCount(meta.forks_count),
    community,
  };
}

/** 读取线上现有 stats.json：既拿 sha（更新必需），也拿 community 旧值用于容错。 */
async function currentFile() {
  try {
    const res = await fetch(`${API}/repos/${REPO}/contents/stats.json?ref=${BRANCH}`, { headers });
    if (!res.ok) return { sha: null, community: null };
    const data = await res.json();
    let community = null;
    if (data?.content) {
      try {
        community = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'))?.community ?? null;
      } catch { /* 旧格式或解析失败，忽略 */ }
    }
    return { sha: data?.sha || null, community };
  } catch {
    return { sha: null, community: null };
  }
}

async function updateStats(stats, sha) {
  const res = await fetch(`${API}/repos/${REPO}/contents/stats.json`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: `chore: refresh stats.json (${stats.latestRelease}, ${stats.starsLabel} stars)`,
      content: Buffer.from(`${JSON.stringify(stats, null, 2)}\n`).toString('base64'),
      branch: BRANCH,
      ...(sha ? { sha } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`PUT contents -> HTTP ${res.status}: ${await res.text()}`);
  }
}

const { sha, community: previousCommunity } = await currentFile();
const stats = await buildStats(previousCommunity);
const c = stats.community;
console.log(`生成 stats.json：${stats.latestRelease} · ${stats.starsLabel} stars · ${stats.forksLabel} forks`);
console.log(`社区：${c.contributors} 贡献者 / ${c.commits} 提交 / ${c.discussions} 讨论 / ${c.agents} Agent 接入 / ${c.openIssues} Issue / ${c.openPulls} PR`);

if (DRY_RUN) {
  console.log('dry-run：未更新远端文件');
} else {
  await updateStats(stats, sha);
  console.log(`已更新 ${REPO}#${BRANCH} 上的 stats.json${sha ? `（覆盖 ${sha.slice(0, 8)}）` : '（新建）'}`);
}
