import type { WorkflowDeps } from '../workflows/index.js';
import type { WorkflowRunner } from '../workflows/types.js';
import { refusal } from '../library/refuse.js';
import { Scheduler } from './scheduler.js';
import type { Schedules } from './types.js';
import { thisMac, type World } from './world.js';

export type { Schedules } from './types.js';

export interface ScheduleDeps extends WorkflowDeps {
  runner: WorkflowRunner;
}

const refuse = (): never => {
  throw refusal('gone', 404);
};

/** Knows no task and has no timer. */
export const NO_SCHEDULES: Schedules = {
  start: () => {},
  stop: () => {},
  check: () => {},
  ofThread: () => null,
  overview: () => ({ tasks: [], usedToday: 0, perDay: 0, allPaused: false, news: [] }),
  save: refuse,
  doNow: async () => refuse(),
  wish: refuse,
  seen: () => {},
  pauseAll: () => {},
  goOnWithAll: () => {},
  remove: () => {},
  countOf: () => 0,
  signedInAgain: () => {},
};

export const createSchedules = (deps: ScheduleDeps, world: World = thisMac()): Schedules => new Scheduler(deps, world);
