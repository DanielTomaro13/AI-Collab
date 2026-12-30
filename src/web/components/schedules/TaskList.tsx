import { useState } from 'react';
import type { SchedulesOverview, ScheduleView } from '../../../shared/schedules.js';
import { schedulesApi } from '../../lib/api-schedules.js';
import { sayItIsOn } from '../../lib/push-offer.js';
import { sayState } from '../../lib/schedule-words.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { useTaskActs, wordsOf } from '../../lib/use-task-acts.js';

interface TaskListProps {
  overview: SchedulesOverview | null;
  /** What the Mac has answered to a tap here. */
  onAnswer: (change: ScheduleView | SchedulesOverview) => void;
  /** Asks the Mac how it is now. */
  onRefresh: () => void;
  onOpen: (task: ScheduleView) => void;
  onToast: Toast;
}

/** The tasks of the owner, each with its switch. It is only drawn when there are any. */
export function TaskList({ overview, onAnswer, onRefresh, onOpen, onToast }: TaskListProps) {
  const [sending, setSending] = useState(false);
  const { busy, switchTo } = useTaskActs({ onToast, onDone: onAnswer, onOutdated: onRefresh });
  if (!overview || overview.tasks.length === 0) return null;
  const { tasks, usedToday, perDay, allPaused } = overview;

  const all = async (ask: () => Promise<SchedulesOverview>) => {
    setSending(true);
    try {
      onAnswer(await ask());
    } catch (err) {
      onToast(wordsOf(err));
    } finally {
      setSending(false);
    }
  };
  const toggle = async (view: ScheduleView) => {
    // What it may do in its connections stands in its sheet, and takes a yes there.
    if (view.state !== 'on' && view.task.connections) return onOpen(view);
    // A task that only failed to run is already on. Its row stays as it is while the Mac answers.
    const now = await switchTo(view, view.state !== 'on');
    if (now?.state === 'on') sayItIsOn(now, onToast);
  };

  return (
    <div className="task-list">
      <div className="task-list-head">
        <span className="option-card-desc">
          Today: {usedToday} of {perDay} questions used
        </span>
        {allPaused ? (
          <button type="button" className="btn-ghost" disabled={sending} onClick={() => void all(schedulesApi.goOnWithAll)}>
            Go on with all
          </button>
        ) : (
          tasks.some(({ state }) => state === 'on') && (
            <button type="button" className="btn-ghost" disabled={sending} onClick={() => void all(schedulesApi.pauseAll)}>
              Pause all
            </button>
          )
        )}
      </div>
      <ul>
        {tasks.map((view) => {
          const { words, isProblem } = sayState(view);
          const { title } = view.task;
          const isOn = view.state === 'on';
          return (
            <li key={view.id} className="task-row">
              <button type="button" className="option-card" onClick={() => onOpen(view)}>
                <span className="option-card-title">{title}</span>
                <span className={isProblem ? 'option-card-desc is-problem' : 'option-card-desc'}>{words}</span>
              </button>
              <button
                type="button"
                role="switch"
                className="task-switch"
                aria-checked={isOn}
                aria-label={title}
                disabled={busy || sending}
                onClick={() => void toggle(view)}
              >
                <span className="switch-track" aria-hidden="true">
                  <span className="switch-thumb" />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <h4 className="field-label">Ready to go</h4>
    </div>
  );
}
