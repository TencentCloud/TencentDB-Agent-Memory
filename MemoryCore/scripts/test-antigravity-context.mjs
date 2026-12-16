// Run from MemoryCore with node --import tsx --test scripts/test-antigravity-context.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { handleV2Route } from '../src/gateway/v2-router.ts';
import { MetadataError, MetadataService } from '../src/metadata/service/metadata-service.ts';
import { OpenAIEmbeddingService } from '../src/core/store/embedding.ts';

function fixture() {
  const caller = { user_id: 'owner', agent_id: 'self', team_id: 'team', session_id: 'agy-' + randomUUID() };
  const headers = { authorization: 'Bearer test', 'x-tdai-service-id': 'demo', 'x-tdai-user-key': 'local' };
  const asset = {
    asset_id: 'chat_memory-team-other',
    asset_type: 'chat_memory',
    team_id: 'team',
    owner_user_id: 'friend',
  };
  const metadata = {
    configParams: { getEffectiveParam: async () => '1', isAssetTypeEnabledForUser: async () => true },
    verifyAuth: async () => ({ user_id: 'owner', status: 'active' }),
    canCaptureNativeSession: async () => true,
    nativeState: { readNativeState: async () => JSON.stringify(['team', 'self', null]) },
    listAgentFixedAssetsWithDetail: async () => ({ items: [asset], total: 1 }),
    getVisibleFixedAsset: async () => asset,
    resolveChatMemoryTargets: MetadataService.prototype.resolveChatMemoryTargets,
    getAssetById: async () => asset,
    getAgentById: async (id) => ({
      agent_id: id,
      owner_user_id: 'friend',
      team_id: 'team',
      status: 'active',
    }),
    listAllAgentIdsByTeam: async () => ['self', 'other'],
  };
  const seen = [];
  const store = {
    isFtsAvailable: () => true,
    searchL1Fts: async (q, limit, scope) => {
      seen.push(scope);
      return [{ record_id: 'r-' + scope.agentId, type: 'fact', score: 1, content: 'hit-' + scope.agentId }];
    },
    searchL1Vector: async () => {
      seen.push('vector');
      return [];
    },
  };
  const quiet = () => {};
  const deps = {
    getMetadataService: async () => metadata,
    getStore: () => store,
    getStorage: () => undefined,
    getEmbedding: () => undefined,
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
  };
  async function read(extra = {}, operation = 'context') {
    let response;
    const body = { ...caller, phase: 'turn', query: 'glacier', include_assets: true, ...extra };
    await handleV2Route(
      { headers },
      {},
      '/v3/native/antigravity/' + operation,
      'POST',
      async () => body,
      (_, status, value) => {
        response = { status, ...value };
      },
      deps,
    );
    return response;
  }
  return { read, deps, metadata, seen, asset, store };
}

test('a slow HTTP embedding is cancelled, both FTS partitions survive and use one embedding request', async (t) => {
  const { read, deps, seen } = fixture();
  let requests = 0,
    disconnected = false;
  const server = createServer((req, res) => {
    req.resume();
    requests++;
    res.on('close', () => {
      disconnected = true;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const provider = new OpenAIEmbeddingService({
    provider: 'openai',
    model: 'test',
    dimensions: 2,
    apiKey: 'test',
    baseUrl: 'http://127.0.0.1:' + server.address().port,
  });
  deps.getEmbedding = () => provider;
  const response = await read({ read_timeout_ms: 900 });
  assert.equal(response.code, 0);
  assert.equal(response.data.search_degraded, true);
  assert.equal(response.data.items[0].content, 'hit-self');
  assert.equal(response.data.shared[0].items[0].content, 'hit-other');
  assert.deepEqual(seen.map((s) => s.userId).sort(), ['friend', 'owner']);
  await delay(600);
  assert.equal(disconnected, true);
  assert.equal(requests, 1);
});

test('a late non-cancellable embedding cannot launch vector work after deadline', async () => {
  const { read, deps, seen } = fixture();
  const late = Promise.withResolvers();
  deps.getEmbedding = () => ({ embed: () => late.promise });
  const response = await read({ read_timeout_ms: 400 });
  assert.equal(response.data.items[0].content, 'hit-self');
  late.resolve(new Float32Array([1, 0]));
  await delay(10);
  assert.ok(!seen.includes('vector'));
  assert.equal((await read({ read_timeout_ms: -1 })).code, 400);
});

test('a missing or orphaned source fails closed, keeping the local context usable', async () => {
  const { read, metadata, asset } = fixture();
  const query = () => read({ asset_id: asset.asset_id, operation: 'memory.find' }, 'assets/query');
  assert.equal((await query()).data.items[0].content, 'hit-other');
  metadata.listAllAgentIdsByTeam = async () => [];
  assert.equal((await query()).status, 403);
  metadata.resolveChatMemoryTargets = async () => [];
  assert.equal((await query()).status, 403);
  const result = await read();
  assert.equal(result.data.shared, undefined);
  assert.equal(result.data.items[0].content, 'hit-self');
});

test('disappearing shared assets return a uniform denial at each lookup stage', async () => {
  for (const [method, code] of [
    ['resolveChatMemoryTargets', 'asset_not_found'],
    ['resolveChatMemoryTargets', 'asset_type_mismatch'],
    ['resolveChatMemoryTargets', 'agent_not_found'],
    ['getAgentById', 'agent_not_found'],
    ['getVisibleFixedAsset', 'asset_not_found'],
  ]) {
    const { read, metadata, asset, seen } = fixture();
    metadata[method] = async () => { throw new MetadataError(code, 'private source detail'); };
    const denied = await read({ asset_id: asset.asset_id, operation: 'memory.find' }, 'assets/query');
    assert.equal(denied.status, 403, method + ':' + code);
    assert.equal(denied.code, 403);
    assert.equal(denied.message, 'ASSET_NOT_BOUND');
    assert.doesNotMatch(JSON.stringify(denied), /private source detail/);
    assert.equal(seen.length, 0);
    const local = await read();
    assert.equal(local.status, 200);
    assert.equal(local.data.shared, undefined);
    assert.equal(local.data.items[0].content, 'hit-self');
    assert.deepEqual(seen.map((scope) => scope.agentId), ['self']);
  }
});

test('an unexpected storage failure is not reported as a revoked binding', async () => {
  const { read, metadata, asset } = fixture();
  metadata.resolveChatMemoryTargets = async () => { throw Error('private storage failure'); };
  const response = await read({ asset_id: asset.asset_id, operation: 'memory.find' }, 'assets/query');
  assert.equal(response.status, 500);
  assert.doesNotMatch(JSON.stringify(response), /private storage failure/);
});

test('large catalog discovers shared memory independently of Skills and rechecks current access', async () => {
  const { read, metadata, asset } = fixture();
  metadata.listAgentFixedAssetsWithDetail = async ({ asset_types, offset }) => {
    if (asset_types?.length !== 1) return { items: [], total: 501 };
    assert.deepEqual(asset_types, ['chat_memory']);
    return { items: offset === 100 ? [asset] : [], total: 101 };
  };
  assert.equal((await read()).data.shared[0].asset_id, asset.asset_id);
  metadata.getVisibleFixedAsset = async () => null;
  assert.equal((await read()).data.shared, undefined);
});

test('a caller task filters local L1 only, shared recall matches explicit memory.find', async () => {
  const { read, metadata, asset, store, seen } = fixture();
  metadata.nativeState.readNativeState = async () => JSON.stringify(['team', 'self', 'local-task']);
  const search = store.searchL1Fts;
  store.searchL1Fts = async (q, limit, scope) => {
    const rows = await search(q, limit, scope);
    return scope.agentId === 'other' && scope.taskId ? [] : rows;
  };
  const task = { task_id: 'local-task' };
  const manual = await read({ ...task, asset_id: asset.asset_id, operation: 'memory.find' }, 'assets/query');
  const auto = await read(task);
  assert.equal(manual.data.items[0].content, 'hit-other');
  assert.equal(auto.data.items[0].content, 'hit-self');
  assert.equal(seen.find((s) => s.agentId === 'self').taskId, task.task_id);
  assert.deepEqual(seen.filter((s) => s.agentId === 'other').map((s) => s.taskId), [undefined, undefined]);
  assert.deepEqual(auto.data.shared[0].items, manual.data.items);
});

test('explicitly selecting the local memory asset preserves the task filter', async () => {
  const { read, metadata, asset, seen } = fixture();
  Object.assign(asset, { asset_id: 'chat_memory-team-self', owner_user_id: 'owner' });
  metadata.getAgentById = async (agent_id) => ({
    agent_id, owner_user_id: 'owner', team_id: 'team', status: 'active',
  });
  const result = await read({
    session_id: undefined, asset_id: asset.asset_id, operation: 'memory.find', task_id: 'my-task',
  }, 'assets/query');
  assert.equal(result.code, 0);
  assert.equal(seen[0].taskId, 'my-task');
});

test('sessionless diagnostics and MCP reauthorize without touching native state', async () => {
  const { read, metadata, asset } = fixture();
  const bare = { session_id: undefined };
  let authorizations = 0;
  metadata.canCaptureNativeSession = async () => ++authorizations <= 2;
  Object.defineProperty(metadata, 'nativeState', { get() { assert.fail('read accessed native state'); } });
  assert.equal((await read(bare, 'binding/check')).data.protocol_version, 1);
  const request = { ...bare, asset_id: asset.asset_id, operation: 'memory.find' };
  assert.equal((await read(request, 'assets/query')).data.items[0].content, 'hit-other');
  assert.equal((await read(request, 'assets/query')).status, 403);
  assert.equal((await read(bare, 'context')).status, 400);
  assert.equal((await read(bare, 'skill/flush')).status, 400);
  assert.equal(authorizations, 3);
});
