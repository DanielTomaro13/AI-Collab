import type { RunStatus } from './types.js';

const ENDED_EARLY = new Set<RunStatus>(['aborted', 'failed', 'interrupted']);

/** Whether a run ended before it was done: stopped by the owner, by a fault or by a restart. */
export function endedEarly(status: RunStatus): boolean {
  return ENDED_EARLY.has(status);
}
