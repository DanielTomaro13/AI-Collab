import type { RunCeiling } from '../../shared/access.js';
import type { OwnerProof } from '../../shared/connections.js';
import type { ScheduledTask, SchedulesOverview, ScheduleView } from '../../shared/schedules.js';
import { apiFetch } from './api.js';

const addressOf = (id: string, act = '') => `/api/schedules/${encodeURIComponent(id)}${act}`;
const send = <T>(address: string, method: 'POST' | 'PUT' | 'DELETE', body: unknown = {}) =>
  apiFetch<T>(address, { method, body: JSON.stringify(body) });

export interface SaveSchedule {
  task: ScheduledTask;
  on: boolean;
  /** It stays off or paused and is done once right after. With a connection that takes the same yes. */
  tryIt?: boolean;
  /** What the task may use, as it stood on the screen. */
  ceiling?: RunCeiling;
  /** `updatedAt` of the version that was changed. */
  basedOn?: number;
  /** The ready-made one it is made from. */
  from?: string;
  /** The yes of the owner, for a task that uses connections. */
  proof?: OwnerProof;
}

export interface DoNow {
  /** Chosen by the device, so a second tap starts nothing. */
  id: string;
  /** The time that was missed and is made up for. */
  dueAt?: number;
  /** Also when most of the plans is used. */
  anyway?: boolean;
}

export const schedulesApi = {
  overview(): Promise<SchedulesOverview> {
    return apiFetch('/api/schedules');
  },

  async save(id: string, input: SaveSchedule): Promise<ScheduleView> {
    return (await send<{ task: ScheduleView }>(addressOf(id), 'PUT', input)).task;
  },

  async doNow(id: string, input: DoNow): Promise<ScheduleView> {
    return (await send<{ task: ScheduleView }>(addressOf(id, '/now'), 'POST', input)).task;
  },

  /** "From now on: no football.", or takes such a wish back. */
  async wish(id: string, change: { add: string } | { remove: string }): Promise<ScheduleView> {
    return (await send<{ task: ScheduleView }>(addressOf(id, '/wishes'), 'POST', change)).task;
  },

  /** The results of this task are not news any more. */
  async seen(id: string): Promise<void> {
    await send(addressOf(id, '/seen'), 'POST');
  },

  pauseAll(): Promise<SchedulesOverview> {
    return send('/api/schedules/pause', 'POST');
  },

  goOnWithAll(): Promise<SchedulesOverview> {
    return send('/api/schedules/go-on', 'POST');
  },

  async remove(id: string): Promise<void> {
    await send(addressOf(id), 'DELETE');
  },
};
