import { EMPTY_FIRST_PAGE_ERROR, type RunResult } from "../sources/run";

// A deployed Seoul collector can still return the original error shape.
const LEGACY_NETWORK_ERRORS = new Set([
  "fetch failed", "terminated", "The operation was aborted due to timeout",
]);

export function shouldRetrySource(result: RunResult): boolean {
  return !!result.error && ((result.retryable ?? LEGACY_NETWORK_ERRORS.has(result.error)) ||
    (result.pages === 1 && result.total === 0 && result.error === EMPTY_FIRST_PAGE_ERROR));
}

export async function retryTransientSources(
  results: RunResult[],
  collect: (ids: string[]) => Promise<RunResult[]>,
): Promise<RunResult[]> {
  const ids = results.filter(shouldRetrySource).map(result => result.source);
  if (!ids.length) return results;
  const retried = new Map((await collect(ids)).map(result => [result.source, result]));
  return results.map(first => {
    const second = retried.get(first.source);
    if (!second) return first;
    // Inserts from a partial first pass are already in the database when the
    // second pass runs and returns those same notices as updates.
    return {
      ...second,
      inserted: (first.inserted ?? 0) + (second.inserted ?? 0),
      rejectedFutureDates: (first.rejectedFutureDates ?? 0) + (second.rejectedFutureDates ?? 0),
    };
  });
}
