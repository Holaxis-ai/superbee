/** Overlap a bounded number of filesystem reads. Drain outstanding handles before a
 * failed batch can be retried, and surface failures in input order, not completion order. */
export async function mapFileReads<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const width = 8;
  for (let start = 0; start < items.length; start += width) {
    const window = items.slice(start, start + width);
    for (const result of await Promise.allSettled(window.map(item => read(item)))) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

/** Path stamps use lstat without opening handles, so they can run in wider batches. */
export async function* stampBatches<T>(
  paths: readonly string[],
  contentStamp: (path: string) => Promise<T>,
  beforeBatch?: () => void,
) {
  const width = 64;
  for (let start = 0; start < paths.length; start += width) {
    beforeBatch?.();
    const batch = paths.slice(start, start + width);
    yield { batch, stamps: await Promise.all(batch.map(path => contentStamp(path))) };
  }
}

/** Equal settled stamps identify the same bytes. Size only estimates read cost. */
export interface ContentStampV1 {
  readonly value: string;
  readonly settled: boolean;
  readonly bytes?: number;
}

/** Share the directory walk across small documents, but bound retries on unreadable files. */
export const MAX_OBSERVATION_BATCH = 1_024;

export interface StaleDocument {
  id: string;
  stamp: ContentStampV1 | undefined;
}

/** Unlike heads, a full read holds bodies through the observation pass. Plan by
 * observed input size. A file may change before open, so always cap the count too.
 * Unknown sizes pay a conservative share of the budget. Oversize files go alone. */
export function* bodyBatches(stale: StaleDocument[], limit: number) {
  const budget = 8 * 1024 * 1024;
  let start = 0;
  let remaining = budget;
  for (const [i, entry] of stale.entries()) {
    const size = entry.stamp?.bytes ?? budget / 128;
    if (i > start && (i - start >= limit || size > remaining)) {
      yield stale.slice(start, i);
      start = i;
      remaining = budget;
    }
    remaining -= size;
  }
  if (start < stale.length) yield stale.slice(start);
}
