/**
 * Bounded-concurrency map.
 *
 * @module lib/map-concurrent
 */

/**
 * Map `items` through an async `fn` with at most `limit` calls in flight.
 *
 * Results keep the order of `items`. A rejection from `fn` rejects the whole
 * call and stops new items from being started, so callers that must not fail
 * should catch inside `fn`.
 *
 * @param items - Inputs to map
 * @param limit - Maximum number of concurrent `fn` calls. Floored; a
 *   non-finite or < 1 value is treated as 1.
 * @param fn - Async mapper, called with the item and its index
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;

  async function worker(): Promise<void> {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  const bound = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  const workers = Math.min(bound, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
