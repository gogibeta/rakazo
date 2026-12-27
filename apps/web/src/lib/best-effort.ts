/**
 * Runs a non-fatal background promise (such as IndexedDB cache persistence or chat prefetching)
 * and resolves to `undefined` if it rejects or is aborted, so background work never crashes UI flows.
 */
export function bestEffort<T>(
  _label: string,
  promise: Promise<T>,
  _signal?: AbortSignal,
): Promise<T | undefined> {
  return promise.catch(() => undefined);
}
