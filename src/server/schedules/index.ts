import type { WorkflowDeps } from '../workflows/index.js';
import type { WorkflowRunner } from '../workflows/types.js';
import type { Schedules } from './types.js';

export type { Schedules } from './types.js';

export interface ScheduleDeps extends WorkflowDeps {
  runner: WorkflowRunner;
}

/** Knows no task and has no timer. */
export const NO_SCHEDULES: Schedules = {
  start: () => {},
  stop: () => {},
  check: () => {},
  ofThread: () => null,
};

export function createSchedules(_deps: ScheduleDeps): Schedules {
  return { ...NO_SCHEDULES };
}
