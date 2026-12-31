/**
 * Hint for Codex `/v1/responses` upstream failures.
 *
 * MemoryProxy forwards Codex requests to the upstream as OpenAI Responses API
 * (`POST /v1/responses`) without translating them to `/v1/chat/completions`.
 * OpenAI-compatible gateways that only implement chat/completions typically
 * answer with 400/404/405, which looks like a bare upstream error to the user.
 * Surface an actionable hint pointing at the per-agent override instead.
 */

const RESPONSES_ROUTE_MISSING_STATUSES = new Set([400, 404, 405]);

/**
 * Return an operator-facing hint when the upstream status suggests the
 * upstream does not implement the Responses API, otherwise null.
 */
export function responsesApiUpstreamHint(status: number): string | null {
  if (!RESPONSES_ROUTE_MISSING_STATUSES.has(status)) return null;
  return (
    `upstream returned ${status} for Codex /v1/responses; it may not implement the OpenAI Responses API ` +
    "(chat/completions-only upstreams are not translated). " +
    "Set upstream.agents.codex.url to a Responses-compatible gateway, see agents/codex/README.md."
  );
}
