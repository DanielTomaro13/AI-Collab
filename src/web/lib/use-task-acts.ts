import { useRef, useState } from 'react';
import type { ScheduleView } from '../../shared/schedules.js';
import { ApiClientError, generateIdempotencyKey } from './api.js';
import { schedulesApi, type DoNow } from './api-schedules.js';
import { zoneHere } from './schedule-words.js';

/** What went wrong, in words for the owner. */
export function wordsOf(err: unknown): string {
  if (!(err instanceof ApiClientError)) return 'Could not do that. Try again.';
  return err.status === 0 ? 'Your Mac is needed for that, and it cannot be reached.' : err.message;
}

export interface TaskActs {
  busy: boolean;
  switchTo: (view: ScheduleView, on: boolean) => Promise<ScheduleView | null>;
  doNow: (view: ScheduleView, how?: Omit<DoNow, 'id'>) => Promise<ScheduleView | null>;
  useZoneHere: (view: ScheduleView) => Promise<ScheduleView | null>;
  wish: (view: ScheduleView, change: { add: string } | { remove: string }) => Promise<ScheduleView | null>;
}

interface TaskActOptions {
  onToast: (msg: string) => void;
  onDone?: (view: ScheduleView) => void;
  /** Another device was faster, so what is on screen is not true any more. */
  onOutdated?: () => void;
}

/** What the owner taps for a task that is already set up. One thing at a time, so a second tap does nothing. */
export function useTaskActs(opts: TaskActOptions): TaskActs {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const act = async (ask: () => Promise<ScheduleView>): Promise<ScheduleView | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    try {
      const view = await ask();
      opts.onDone?.(view);
      return view;
    } catch (err) {
      opts.onToast(wordsOf(err));
      if (err instanceof ApiClientError && (err.status === 404 || err.status === 409)) opts.onOutdated?.();
      return null;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return {
    busy,
    switchTo: ({ id, task, updatedAt }, on) => act(() => schedulesApi.save(id, { task, on, basedOn: updatedAt })),
    doNow: ({ id }, how = {}) => act(() => schedulesApi.doNow(id, { id: generateIdempotencyKey(), ...how })),
    useZoneHere: ({ id, task, state, updatedAt }) =>
      act(() => schedulesApi.save(id, { task: { ...task, zone: zoneHere() }, on: state === 'on', basedOn: updatedAt })),
    wish: ({ id }, change) => act(() => schedulesApi.wish(id, change)),
  };
}
