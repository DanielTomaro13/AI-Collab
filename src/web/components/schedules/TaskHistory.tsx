import type { ScheduleView } from '../../../shared/schedules.js';
import { joinMissed, sayRun } from '../../lib/schedule-words.js';

const SHOWN = 10;

/** What ran, what did not, and why. The newest comes first. */
export function TaskHistory({ view, onOpen }: { view: ScheduleView; onOpen: (threadId: string) => void }) {
  const { task, threadId } = view;
  const history = joinMissed(view.history);
  if (history.length === 0) return null;
  const row = (run: (typeof history)[number]) => (
    <li key={run.dueAt} className={run.state === 'missed' || run.state === 'failed' ? 'task-history-problem' : undefined}>
      {sayRun(run, task.zone)}
    </li>
  );
  return (
    <section className="field-group task-history" aria-label="So far">
      <h3 className="field-label">So far</h3>
      <ul>{history.slice(0, SHOWN).map(row)}</ul>
      {history.length > SHOWN && (
        <details className="fold">
          <summary>Earlier: {history.length - SHOWN}</summary>
          <ul>{history.slice(SHOWN).map(row)}</ul>
        </details>
      )}
      {threadId && (
        <button type="button" className="btn-secondary" onClick={() => onOpen(threadId)}>
          Open its conversation
        </button>
      )}
    </section>
  );
}
