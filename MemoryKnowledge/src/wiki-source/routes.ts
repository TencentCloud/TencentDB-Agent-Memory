/**
 * wiki-source routes —— 外部 wiki 的列文档 / 导入。
 *
 * **只做拉取与写盘，不触发 ingest**（文档 §3.1 第 ⑦ 步）：
 * 外部导入与手工上传共用同一个 Ingest 入口，差别只在文件来源。
 *
 * 认证由 KS 注入：从 credentialStore 按 wiki_id 取凭据，
 * 组装成 SourceContext 传给 provider；provider 不自行读库。
 */

import { Hono, type Context } from "hono";

import { wrapOk, wrapError, isValidIdSegment } from "../api-helpers.js";
import type { ICredentialStore } from "../source-auth/types.js";
import type { WikiSourceRegistry } from "./registry.js";
import type { CrawlOptions } from "./types.js";
import type { WikiServiceLike } from "./import-runner.js";
import { runImport } from "./import-runner.js";

export interface WikiSourceRouteDeps {
  registry: WikiSourceRegistry;
  credentialStore: ICredentialStore;
  wikiService: WikiServiceLike;
}

interface Actor {
  serviceId: string;
  teamId: string;
  userId: string;
}

function actor(c: { req: { header(name: string): string | undefined } }): Actor | null {
  const serviceId = c.req.header("x-tdai-service-id");
  const teamId = c.req.header("x-tdai-team-id");
  const userId = c.req.header("x-tdai-user-id");
  if (!isValidIdSegment(serviceId) || !isValidIdSegment(teamId) || !isValidIdSegment(userId)) {
    return null;
  }
  return { serviceId: serviceId as string, teamId: teamId as string, userId: userId as string };
}

export function createWikiSourceRoutes(deps: WikiSourceRouteDeps): Hono {
  const app = new Hono();

  /**
   * /list 和 /import 用同一组 { wiki_id, source_url, provider_id, crawl? } 列页。
   * 导入时按当前列表校验 page_ids，省略 crawl 则沿用 provider 默认策略。
   */
  const handle = (action: "list" | "import") => async (c: Context) => {
    const a = actor(c);
    if (!a) return c.json(wrapError(401, "missing or invalid identity headers"));

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(wrapError(400, "invalid JSON body"));
    }

    const wikiId = typeof body.wiki_id === "string" ? body.wiki_id : "";
    const sourceUrl = typeof body.source_url === "string" ? body.source_url : "";
    const providerId = typeof body.provider_id === "string" ? body.provider_id : "";
    if (!isValidIdSegment(wikiId)) return c.json(wrapError(400, "wiki_id is required"));
    if (!sourceUrl) return c.json(wrapError(400, "source_url is required"));
    if (!providerId) return c.json(wrapError(400, "provider_id is required"));

    // 遍历策略（可选）：mode 仅接受 tree/links；maxDepth 须为 ≥1 整数（仅 links 有意义）
    let crawl: CrawlOptions | undefined;
    if (body.crawl && typeof body.crawl === "object") {
      const raw = body.crawl as Record<string, unknown>;
      const mode = raw.mode;
      if (mode !== undefined && mode !== "tree" && mode !== "links") {
        return c.json(wrapError(400, "crawl.mode must be 'tree' or 'links'"));
      }
      const maxDepth = raw.maxDepth;
      if (maxDepth !== undefined) {
        if (typeof maxDepth !== "number" || !Number.isInteger(maxDepth) || maxDepth < 1) {
          return c.json(wrapError(400, "crawl.maxDepth must be an integer >= 1"));
        }
      }
      crawl = {
        ...(mode ? { mode } : {}),
        ...(typeof maxDepth === "number" ? { maxDepth } : {}),
      };
    }

    // 凭据按 wiki_id 取；不存在 → 401 NEED_CREDENTIAL（前端弹填写页）
    const ref = { type: "wiki" as const, serviceId: a.serviceId, resourceId: wikiId };
    const cred = deps.credentialStore.get(ref);
    if (!cred) {
      return c.json(wrapError(401, "NEED_CREDENTIAL: no credential for this wiki"));
    }
    const providerIdForWiki = deps.credentialStore.status(ref)?.provider_id ?? providerId;

    try {
      if (action === "import") {
        // 省略 page_ids 时导入全部非目录节点，空数组则不导入。
        const pageIds = Array.isArray(body.page_ids)
          ? body.page_ids.filter((x): x is string => typeof x === "string")
          : undefined;
        const result = await runImport({
          registry: deps.registry,
          wikiService: deps.wikiService,
          providerId: providerIdForWiki,
          secret: cred.secret,
          username: cred.username,
          serviceId: a.serviceId,
          teamId: a.teamId,
          wikiId,
          sourceUrl,
          pageIds,
          crawl,
        });
        return c.json(wrapOk(result));
      }

      const { provider, ctx } = deps.registry.contextFor(providerIdForWiki, cred.secret, cred.username);
      const root = await provider.resolveRoot(ctx, sourceUrl);
      const pages = await provider.listPages(ctx, root, crawl);
      return c.json(
        wrapOk({
          root,
          pages,
          // 目录节点不可下载，前端据此置灰
          importable: pages.filter((p) => !p.isDir).length,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(wrapError(502, `${action} failed: ${msg}`));
    }
  };

  app.post("/list", handle("list"));
  app.post("/import", handle("import"));
  return app;
}
