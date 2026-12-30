import type { ScheduleView } from '../../../shared/schedules.js';
import type { RunRecord } from '../../../shared/types.js';

interface TaskHeadingProps {
  run: RunRecord;
  /** Null when the task was deleted. The result stays. */
  task: ScheduleView | null;
}

/** "Tuesday 5 January, 6:50" above a result, in place of the question that is the same each time. */
export function TaskHeading(_props: TaskHeadingProps) {
  return null;
}
