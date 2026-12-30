import type { ScheduledRun, ScheduleView } from '../../../shared/schedules.js';
import type { RunRecord } from '../../../shared/types.js';
import { sayState } from '../../lib/schedule-words.js';
import { useTaskActs } from '../../lib/use-task-acts.js';
import { timeOf } from './TaskHeading.js';

interface NextTimeProps {
  run: RunRecord | null;
  task: ScheduleView;
  /** The last thing in the conversation, and nothing is being written. */
  isLast: boolean;
  onDifferent: () => void;
  onToast: (msg: string) => void;
}

const isResult = ({ state }: ScheduledRun): boolean => state === 'ready' || state === 'nothing_new';

/** At the end of the conversation of a task: what the next results should do differently, or the same time once more. */
export function NextTime({ run, task, isLast, onDifferent, onToast }: NextTimeProps) {
  const { busy, doNow } = useTaskActs({ onToast });
  const [newest] = task.history;
  const line = run ? timeOf(run, task)?.line : undefined;
  if (line?.state === 'failed') {
    // Most of the time the line above the message box offers the same.
    if (line !== newest || sayState(task).act) return null;
    return (
      <button type="button" className="btn-secondary next-time" disabled={busy} onClick={() => void doNow(task, { dueAt: line.dueAt })}>
        Do it now
      </button>
    );
  }
  if (!isLast || newest?.state === 'running' || !task.history.some(isResult)) return null;
  return (
    <button type="button" className="btn-ghost next-time" aria-haspopup="dialog" onClick={onDifferent}>
      Different next time…
    </button>
  );
}
