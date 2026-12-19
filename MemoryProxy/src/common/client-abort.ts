/**
 * Node 22/24 fetch preserves the abort reason through AbortSignal.any,
 * withStreamIdleWarning and tee for Hono's non-empty disconnect strings,
 * the default DOMException and custom Errors. A different AbortError can
 * race the disconnect, so match the reason itself, not just the name.
 */
export function isClientAbort(err: unknown, clientSignal?: AbortSignal): boolean {
  return clientSignal?.aborted === true && Object.is(err, clientSignal.reason);
}

/**
 * Node 22/24 fetch replaces falsy abort reasons. Normalize once per request,
 * before timeout composition, so fetch and the tap compare the same reason.
 */
export function stableClientSignal(source: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(source.reason || undefined);
  if (source.aborted) forwardAbort();
  else {
    source.addEventListener("abort", forwardAbort, { once: true });
    // Retain the request's source while fetch/the tap retains the bridge;
    // remove its listener on cancellation. Both are request-scoped.
    controller.signal.addEventListener("abort", () => {
      source.removeEventListener("abort", forwardAbort);
    }, { once: true });
  }
  return controller.signal;
}
