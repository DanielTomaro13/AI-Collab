import { useEffect, useState } from 'react';
import type { ThreadSummary } from '../../shared/types.js';
import { api } from './api.js';

/** The archived conversations while they are shown. They are read again whenever the list changes. */
export function useArchivedThreads(
  shown: boolean,
  list: readonly ThreadSummary[],
): { threads: ThreadSummary[] | null; failed: boolean } {
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!shown) return;
    let wanted = true;
    api.listThreads('archived').then(
      (archived) => {
        if (!wanted) return;
        setThreads(archived);
        setFailed(false);
      },
      () => wanted && setFailed(true),
    );
    return () => {
      wanted = false;
    };
  }, [shown, list]);
  return { threads, failed };
}
