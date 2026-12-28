import { useEffect, useState } from 'react';
import { listCachedThreadIds } from './offline-cache.js';

/**
 * The conversations that open without the Mac. Null while it can be reached, when all of them do.
 * Not to be asked without a list: looking would create an empty store on a device that has none.
 */
export function useSavedThreads(offline: boolean, listOpen: boolean): ReadonlySet<string> | null {
  const [saved, setSaved] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!offline) {
      setSaved(null);
      return;
    }
    let cancelled = false;
    void listCachedThreadIds().then((ids) => {
      if (!cancelled && ids) setSaved(new Set(ids));
    });
    return () => {
      cancelled = true;
    };
  }, [offline, listOpen]);
  return saved;
}
