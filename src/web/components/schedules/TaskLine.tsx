import type { ScheduleView } from '../../../shared/schedules.js';

interface TaskLineProps {
  task: ScheduleView;
  onChange: () => void;
}

/** Says above the message box when the task of this conversation comes next. */
export function TaskLine(_props: TaskLineProps) {
  return null;
}
