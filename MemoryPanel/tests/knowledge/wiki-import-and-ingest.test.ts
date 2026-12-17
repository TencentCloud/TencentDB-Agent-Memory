import { Hono, type MiddlewareHandler } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpKnowledgeClient } from '../../src/panel/kernel/adapters/http-knowledge-client.js';
import { registerKnowledgeSourceRoutes } from '../../src/panel/http/routes/knowledge/source-routes.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import type { WikiSourceImportResult } from '../../src/panel/kernel/ports/knowledge-client-port.js';
import { registerKnowledgeWikiRoutes } from '../../src/panel/http/routes/knowledge/wiki-routes.js';

vi.mock('../../src/panel/http/middleware/validate-panel-headers.js', () => ({
  validatePanelMetaHeaders: (): MiddlewareHandler => (context, next) => {
    context.set('panelMeta', {
      instanceId: 'test-instance', gatewayEndpoint: 'https://example.invalid', gatewayApiKey: '',
    });
    return next();
  },
}));

vi.mock('../../src/panel/http/routes/knowledge/common.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/panel/http/routes/knowledge/common.js')>()),
  requireTeamMember: vi.fn(async () => ({ userId: 'test-user' })),
  requireWikiWritable: vi.fn(async () => ({ userId: 'test-user', asset: { team_id: 'test-team' } })),
}));

const partialImport: WikiSourceImportResult = {
  imported: 1,
  skippedDirs: 1,
  failed: [{ id: 'missing', error: 'requested page not found in current source listing' }],
  warnings: [],
};

function setup(result: WikiSourceImportResult) {
  const wikiSourceImport = vi.fn().mockResolvedValue(result);
  const wikiIngest = vi.fn().mockResolvedValue({ wiki_id: 'test-wiki', status: 'pending' });
  const app = new Hono();
  registerKnowledgeWikiRoutes(app, {
    knowledgeClientFactory: () => ({ wikiSourceImport, wikiIngest }),
    logger: { info: vi.fn(), error: vi.fn() },
  } as unknown as PanelDeps);
  return {
    wikiIngest,
    async submit() {
      const response = await app.request('/knowledge/wiki/import-and-ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          wiki_id: 'test-wiki',
          mode: 'external',
          source_url: 'https://example.invalid/wiki',
          provider_id: 'fixture',
          page_ids: ['missing', 'valid'],
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).data;
    },
  };
}

describe('external Wiki crawl options', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['/knowledge/source/wiki/list', '/v3/wiki-source/list'],
    ['/knowledge/source/wiki/import', '/v3/wiki-source/import'],
    ['/knowledge/wiki/import-and-ingest', '/v3/wiki-source/import'],
  ])('forwards the preview options from %s to Knowledge', async (path, target) => {
    const app = new Hono();
    const baseUrl = 'https://example.invalid';
    const client = new HttpKnowledgeClient({ baseUrl, authToken: '' });
    const deps = {
      knowledgeClientFactory: () => client,
      logger: { info: vi.fn() },
    } as unknown as PanelDeps;
    registerKnowledgeSourceRoutes(app, deps);
    registerKnowledgeWikiRoutes(app, deps);
    const fetchKs = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ code: 0, data: { imported: 0 } }),
    );
    const submit = (maxDepth: number) => app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        team_id: 'team', wiki_id: 'wiki', provider_id: 'iwiki', source_url: baseUrl + '/p/100',
        mode: 'external', page_ids: ['200'], crawl: { mode: 'links', maxDepth },
      }),
    });

    expect((await submit(1)).status).toBe(200);
    const [url, init] = fetchKs.mock.calls[0];
    expect(url).toBe(baseUrl + target);
    expect(JSON.parse(String(init?.body))).toMatchObject({ crawl: { mode: 'links', maxDepth: 1 } });

    expect((await submit(2)).status).toBe(400);
    expect(fetchKs).toHaveBeenCalledTimes(1);
  });
});

describe('external Wiki import and ingest', () => {
  it('returns partial failures and still queues ingest for a successful write', async () => {
    const wiki = setup(partialImport);
    expect(await wiki.submit()).toMatchObject({
      ok: true, status: 'pending', import_result: partialImport,
    });
    expect(wiki.wikiIngest).toHaveBeenCalledTimes(1);
    expect(wiki.wikiIngest).toHaveBeenCalledWith('test-wiki', { onBusy: 'replace' });
  });

  it('returns the report without starting or replacing ingest when no pages were written', async () => {
    const result = { ...partialImport, imported: 0 };
    const wiki = setup(result);
    expect(await wiki.submit()).toEqual({
      ok: true, wiki_id: 'test-wiki', ingest_skipped: true, import_result: result,
    });
    expect(wiki.wikiIngest).not.toHaveBeenCalled();
  });

  it('preserves the import report if ingest fails after writing pages', async () => {
    const wiki = setup(partialImport);
    wiki.wikiIngest.mockRejectedValue(new Error('ingest unavailable'));
    expect(await wiki.submit()).toMatchObject({
      ok: false, failed_at: 'ingest', raw_persisted: true, import_result: partialImport,
    });
  });
});
