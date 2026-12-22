/** Pull work as slots free up, preserving input order even across slow reads. */
export async function parallel<T, R>(items: readonly T[], limit: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const entries = items.entries();
  const values: R[] = [];
  async function worker() {
    for (const [i, item] of entries) values[i] = await read(item);
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  return values;
}
