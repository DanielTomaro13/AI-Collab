import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProviderId } from '../../shared/types.js';
import type { WorkShare, WorkloadDays, WorkloadOverview } from '../../shared/workload.js';
import { api } from './api.js';

/** The open conversation, or the last days. */
export type Period = 'thread' | '1' | '7' | '30';

const POLL_ACTIVE_MS = 5000;
const POLL_QUIET_MS = 30_000;

/** Loads the picture while the screen is open and seen, and again when something happens. */
export function useWorkload(period: Period, threadId: string | null, change: string, onToast: (msg: string) => void) {
  const scope = period === 'thread' ? `thread:${threadId}` : period;
  const [loaded, setLoaded] = useState<{
    scope: string;
    period: Period;
    at: number;
    data: WorkloadOverview;
  }>();
  const [failed, setFailed] = useState(false);
  const newest = useRef(0);

  const reload = useCallback(() => {
    newest.current += 1;
    const request = newest.current;
    const days = Number(period) as WorkloadDays;
    api
      .getWorkload(period === 'thread' && threadId ? { threadId } : { days })
      .then((data) => {
        if (request !== newest.current) return;
        setLoaded({ scope, period, at: Date.now(), data });
        setFailed(false);
      })
      .catch(() => {
        if (request === newest.current) setFailed(true);
      });
  }, [period, threadId, scope]);

  useEffect(() => {
    reload();
    return () => {
      newest.current += 1;
    };
  }, [reload]);

  const seenChange = useRef(change);
  useEffect(() => {
    if (seenChange.current === change) return;
    const timer = window.setTimeout(() => {
      seenChange.current = change;
      reload();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [change, reload]);

  const active = (loaded?.data.now.length ?? 0) > 0;
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') reload();
    };
    const timer = window.setInterval(refresh, active ? POLL_ACTIVE_MS : POLL_QUIET_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [active, reload]);

  const patch = (change: Partial<WorkloadOverview>) =>
    setLoaded((prev) => prev && { ...prev, data: { ...prev.data, ...change } });

  /** Shown at once, and taken back when the Mac did not save it. */
  const setShare = async (provider: ProviderId, share: WorkShare) => {
    const before = loaded?.data.shares ?? {};
    patch({ shares: { ...before, [provider]: share } });
    try {
      patch({ shares: { ...before, ...(await api.setWorkShare(provider, share)) } });
    } catch {
      patch({ shares: before });
      onToast('Could not save that. Try again.');
    }
  };

  return {
    data: loaded?.data,
    loadedAt: loaded?.at ?? 0,
    /** False while the figures on screen still belong to the period that was chosen before. */
    fresh: loaded?.scope === scope,
    loadedPeriod: loaded?.period ?? period,
    failed,
    reload,
    setShare,
  };
}
