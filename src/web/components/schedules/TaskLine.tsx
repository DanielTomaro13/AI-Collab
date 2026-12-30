import type { ScheduleView } from '../../../shared/schedules.js';
import { isOver, sayState } from '../../lib/schedule-words.js';
import { useTaskActs } from '../../lib/use-task-acts.js';
import { ZoneHint } from './ZoneHint.js';

interface TaskLineProps {
  task: ScheduleView;
  onChange: () => void;
  onToast: (msg: string) => void;
}

/** Says above the message box when the task of this conversation comes next, or why it does not. */
export function TaskLine({ task: view, onChange, onToast }: TaskLineProps) {
  const { busy, switchTo, doNow, useZoneHere } = useTaskActs({ onToast });
  const { words, isProblem, act, change = 'Change' } = sayState(view);
  const { rule, zone } = view.task;
  const isOff = view.state === 'off' && view.history.length > 0 && !isOver(view.task);
  return (
    <section className="task-line" aria-label="Scheduled task">
      <div className="task-line-row">
        <p className={isProblem ? 'task-line-text is-problem' : 'task-line-text'} role="status">
          {words}
        </p>
        <div className="task-line-buttons">
          {act && (
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void doNow(view, act.how)}>
              {act.label}
            </button>
          )}
          {(isOff || view.state === 'paused') && (
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void switchTo(view, true)}>
              {isOff ? 'Switch it on' : 'Go on'}
            </button>
          )}
          <button type="button" className="btn-ghost" onClick={onChange}>
            {change}
          </button>
        </div>
      </div>
      {view.state === 'on' && (
        <ZoneHint at={rule.at} zone={zone} disabled={busy} onUseHere={() => void useZoneHere(view)} />
      )}
    </section>
  );
}
