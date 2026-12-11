import { Hono, type MiddlewareHandler } from 'hono';
import { describe, expect, it, vi } from 'vitest';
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
