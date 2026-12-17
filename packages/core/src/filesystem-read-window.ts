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
