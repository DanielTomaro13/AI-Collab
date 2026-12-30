import { readExtras } from '../../../shared/run-extras.js';
import type { ScheduledRun, ScheduleView } from '../../../shared/schedules.js';
import type { RunRecord } from '../../../shared/types.js';
import { sayHeading, zoneHere } from '../../lib/schedule-words.js';
import { ChevronIcon, ClockIcon } from '../Icons.js';

/** Which time of the task a run belongs to. `line`: what became of it, unless it was tried again after this run. */
export function timeOf(run: RunRecord, task: ScheduleView | null): { dueAt: number; zone: string; line?: ScheduledRun } | null {
  const at = readExtras(run)?.partOf?.task;
  if (!at) return null;
  const line = task?.history.find(
    ({ dueAt, lastDueAt, startedAt }) => dueAt <= at.dueAt && at.dueAt <= lastDueAt && (startedAt ?? 0) <= run.startedAt,
  );
  return { dueAt: at.dueAt, zone: at.zone ?? task?.task.zone ?? zoneHere(), ...(line ? { line } : {}) };
}

interface TaskHeadingProps {
  run: RunRecord;
  /** Null when the task was deleted. The result stays. */
  task: ScheduleView | null;
  /** Whether what stands below is shown. Without it there is nothing to fold. */
  open?: boolean;
  onToggle: () => void;
}

/** "Tuesday 5 January, 6:50" above a result, in place of the question that is the same each time. */
export function TaskHeading({ run, task, open, onToggle }: TaskHeadingProps) {
  const time = timeOf(run, task);
  if (!time) return null;
  const { when, more } = sayHeading(time.dueAt, time.zone, time.line);
  const words = (
    <>
      <ClockIcon size={18} />
      <span>
        {when}
        {more && <span className="task-heading-more"> · {more}</span>}
      </span>
    </>
  );
  if (open === undefined) return <h3 className="task-heading">{words}</h3>;
  return (
    <h3 className="task-heading">
      <button type="button" aria-expanded={open} onClick={onToggle}>
        {words}
        <ChevronIcon className="chevron" />
      </button>
    </h3>
  );
}
