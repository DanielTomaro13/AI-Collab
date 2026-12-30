import { useCallback, useEffect, useRef, useState } from 'react';
import type { ScheduleNews, SchedulesOverview, ScheduleView } from '../../shared/schedules.js';
import { schedulesApi } from './api-schedules.js';

/** How often to look again while the tasks, or what is new of them, are on screen. */
const LOOK_AGAIN_MS = 15_000;
/** More does not fit above the message box. */
const NEWS_ROWS = 3;

export interface SchedulesState {
  overview: SchedulesOverview | null;
  /** For the empty conversation, the newest first. */
  news: ScheduleNews[];
  dismissNews: () => void;
  refresh: () => Promise<void>;
  /** Shows what the Mac has just answered. */
  put: (change: ScheduleView | SchedulesOverview) => void;
}

/** The owner's scheduled tasks. `shown`: they, or what is new of them, are on screen. */
export function useSchedules({ live, allowed, shown }: { live: boolean; allowed: boolean; shown: boolean }): SchedulesState {
  const [overview, setOverview] = useState<SchedulesOverview | null>(null);
  /** Counts up with every change, so that a list from before it is not shown any more. */
  const versionRef = useRef(0);

  const refresh = useCallback(async () => {
    const version = (versionRef.current += 1);
    try {
      const now = await schedulesApi.overview();
      if (version !== versionRef.current) return;
      setOverview((prev) => (JSON.stringify(prev) === JSON.stringify(now) ? prev : now));
    } catch {
      // What is on screen stays there
    }
  }, []);

  useEffect(() => {
    if (allowed) return;
    versionRef.current += 1;
    setOverview(null);
  }, [allowed]);

  useEffect(() => {
    if (!live) return;
    void refresh();
    const look = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = shown ? window.setInterval(look, LOOK_AGAIN_MS) : undefined;
    document.addEventListener('visibilitychange', look);
    window.addEventListener('online', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('online', look);
    };
  }, [live, shown, refresh]);

  const put = useCallback((change: ScheduleView | SchedulesOverview) => {
    versionRef.current += 1;
    if ('tasks' in change) setOverview(change);
    else {
      setOverview(
        (prev) => prev && { ...prev, tasks: prev.tasks.map((task) => (task.id === change.id ? change : task)) },
      );
    }
  }, []);

  const news = overview?.news ?? NO_NEWS;
  const dismissNews = useCallback(() => {
    versionRef.current += 1;
    setOverview((prev) => prev && { ...prev, news: [] });
    void Promise.allSettled(news.map(({ taskId }) => schedulesApi.seen(taskId))).then(refresh);
  }, [news, refresh]);

  return { overview, news: news.length > NEWS_ROWS ? news.slice(0, NEWS_ROWS) : news, dismissNews, refresh, put };
}

const NO_NEWS: ScheduleNews[] = [];
