import type { AssetCapabilityKey } from '../lib/api/users';

export type ResourceToggleState =
  | { enabled: boolean; status: 'idle' | 'saving' | 'saved' }
  | { enabled: boolean; status: 'failed'; error: string };

export async function saveResourceToggle({
  requests,
  key,
  previous,
  next,
  save,
  update,
}: {
  requests: Map<AssetCapabilityKey, symbol>;
  key: AssetCapabilityKey;
  previous: boolean;
  next: boolean;
  save: (key: AssetCapabilityKey, value: boolean) => Promise<unknown>;
  update: (state: ResourceToggleState) => void;
}): Promise<boolean> {
  // Guard immediately, including events received before React renders the disabled switch.
  if (requests.has(key)) return false;
  const request = Symbol(key);
  requests.set(key, request);
  update({ enabled: next, status: 'saving' });

  let result: ResourceToggleState;
  try {
    await save(key, next);
    result = { enabled: next, status: 'saved' };
  } catch (error) {
    result = {
      enabled: previous,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  // The dialog can close before a request settles. Only its current owner may update the row.
  if (requests.get(key) !== request) return false;
  requests.delete(key);
  update(result);
  return result.status === 'saved';
}
