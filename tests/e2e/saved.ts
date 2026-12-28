import { expect, type Page } from '@playwright/test';

/** Waits until this device holds a copy of the open conversation with its finished answer. */
export async function expectSavedOnDevice(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const name = 'ai-collab-cache';
        // Opening a database that is not there would create an empty one.
        if (!(await indexedDB.databases()).some((db) => db.name === name)) return 'nothing';
        return new Promise<string>((resolve, reject) => {
          const open = indexedDB.open(name);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const store = open.result.transaction('snapshots').objectStore('snapshots');
            const copy = store.get(location.pathname.split('/').pop()!);
            copy.onerror = () => reject(copy.error);
            copy.onsuccess = () => {
              open.result.close();
              const runs: { status: string }[] = copy.result?.runs ?? [];
              resolve(runs.map((run) => run.status).join() || 'nothing');
            };
          };
        });
      }),
    )
    .toMatch(/^completed(,completed)*$/);
}
