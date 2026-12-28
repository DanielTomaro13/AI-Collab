/** Calls `work` for every item, at most `limit` at a time. Stops with the first error. */
export async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (next < items.length && !failed) {
      try {
        await work(items[next++]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  // All have ended here, so nothing is still being written when the caller cleans up.
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
