/**
 * Node 22/24 fetch preserves the abort reason through AbortSignal.any,
 * withStreamIdleWarning and tee for Hono's non-empty disconnect strings,
 * the default DOMException and custom Errors. A different AbortError can
 * race the disconnect, so match the reason itself, not just the name.
 */
export function isClientAbort(err: unknown, clientSignal?: AbortSignal): boolean {
  return clientSignal?.aborted === true && Object.is(err, clientSignal.reason);
}
