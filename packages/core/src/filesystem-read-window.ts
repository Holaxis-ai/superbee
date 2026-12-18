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
