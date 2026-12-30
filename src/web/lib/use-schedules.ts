import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ScheduleNews, SchedulesOverview, ScheduleView } from '../../shared/schedules.js';
import { schedulesApi } from './api-schedules.js';

/** How often to look again while the tasks, or what is new of them, are on screen. */
const LOOK_AGAIN_MS = 15_000;
/** More does not fit above the message box. */
const NEWS_ROWS = 3;

export interface SchedulesState {
  overview: SchedulesOverview | null;
  /** For the empty conversation, the newest first. When these are put away, the next ones come. */
  news: ScheduleNews[];
  dismissNews: () => void;
  refresh: () => Promise<void>;
  /** Shows what the Mac has just answered. */
  put: (change: ScheduleView | SchedulesOverview) => void;
}

interface SchedulesInput {
  live: boolean;
  allowed: boolean;
  /** They, or what is new of them, are on screen. */
  shown: boolean;
  /** The task that says on screen how it is, in its conversation or in its sheet. */
  openTask: ScheduleView | null;
}

/** The owner's scheduled tasks. */
export function useSchedules({ live, allowed, shown, openTask }: SchedulesInput): SchedulesState {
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

  const markSeen = useCallback(
    (taskIds: string[]) => {
      versionRef.current += 1;
      setOverview((prev) => prev && { ...prev, news: prev.news.filter(({ taskId }) => !taskIds.includes(taskId)) });
      void Promise.allSettled(taskIds.map((id) => schedulesApi.seen(id))).then(refresh);
    },
    [refresh],
  );

  const all = overview?.news;
  const news = useMemo(() => all?.slice(0, NEWS_ROWS) ?? [], [all]);
  const dismissNews = useCallback(() => markSeen(news.map(({ taskId }) => taskId)), [markSeen, news]);

  // A conversation hears of its own task at once, so what is new of it is asked for then as well.
  const [newest] = openTask?.history ?? [];
  const openNow = openTask && [openTask.id, openTask.state, openTask.why, newest?.state, newest?.lastDueAt].join();
  useEffect(() => {
    if (live && openNow) void refresh();
  }, [live, openNow, refresh]);

  // Whoever has the task on screen reads there why it did not run. A result is news until its conversation was opened.
  const toldRef = useRef<string | null>(null);
  const told = all?.find(({ taskId, state }) => taskId === openTask?.id && state !== 'ready');
  const toldNow = told ? [told.taskId, told.state, told.dueAt].join() : null;
  useEffect(() => {
    if (!told || !toldNow) return;
    const look = () => {
      // Once is enough, also when the Mac could not write it down.
      if (document.visibilityState !== 'visible' || toldRef.current === toldNow) return;
      toldRef.current = toldNow;
      markSeen([told.taskId]);
    };
    look();
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [toldNow, markSeen]);

  return { overview, news, dismissNews, refresh, put };
}
