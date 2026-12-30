import { useId, useState } from 'react';
import { SCHEDULE_LIMITS, type ScheduleView } from '../../../shared/schedules.js';
import type { RunRecord } from '../../../shared/types.js';
import { useSheet } from '../../lib/hooks.js';
import { useTaskActs } from '../../lib/use-task-acts.js';
import { CloseIcon } from '../Icons.js';
import { timeOf } from './TaskHeading.js';

interface NextTimeProps {
  run: RunRecord;
  task: ScheduleView;
  /** What the owner wrote below the result. It may well be the wish. */
  said?: string;
  onToast: (msg: string) => void;
}

/** Under the newest result: what the next ones should do differently, or the same time once more. */
export function NextTime({ run, task, said = '', onToast }: NextTimeProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [added, setAdded] = useState<string | null>(null);
  const { busy, wish, doNow } = useTaskActs({ onToast });
  const dialogRef = useSheet(open);

  const newest = task.history[0];
  if (!newest || timeOf(run, task)?.line !== newest) return null;
  if (newest.state === 'failed') {
    return (
      <button
        type="button"
        className="btn-secondary next-time"
        disabled={busy}
        onClick={() => void doNow(task, { dueAt: newest.dueAt })}
      >
        Do it now
      </button>
    );
  }
  if (newest.state !== 'ready' && newest.state !== 'nothing_new') return null;

  const place = added === null ? -1 : task.wishes.indexOf(added);
  const save = async () => {
    const now = await wish(task, { add: text });
    if (!now) return;
    setAdded(now.wishes.at(-1) ?? null);
    setOpen(false);
  };
  return (
    <div className="next-time">
      {place >= 0 && (
        <p className="next-time-wish" role="status">
          <span>From now on: {added}</span>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => void wish(task, { remove: place })}>
            Undo
          </button>
        </p>
      )}
      <button
        type="button"
        className="btn-ghost"
        aria-haspopup="dialog"
        onClick={() => {
          setText(said.slice(0, SCHEDULE_LIMITS.wishChars));
          setOpen(true);
        }}
      >
        Different next time…
      </button>
      <dialog
        ref={dialogRef}
        className="sheet-dialog"
        aria-labelledby={`${id}-title`}
        onCancel={(e) => {
          e.preventDefault();
          setOpen(false);
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current && !text) setOpen(false);
        }}
      >
        <div className="sheet-header">
          <h2 id={`${id}-title`} className="sheet-title">
            Different next time
          </h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}>
            <CloseIcon />
          </button>
        </div>
        <div className="sheet-body">
          <div className="field-group">
            <label htmlFor={`${id}-text`} className="field-label">
              What should be different from now on?
            </label>
            <input
              id={`${id}-text`}
              type="text"
              className="field-input"
              maxLength={SCHEDULE_LIMITS.wishChars}
              placeholder="For example: no football"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && text.trim()) void save();
              }}
            />
            <span className="option-card-desc">It counts for every result from now on. You can take it back.</span>
          </div>
        </div>
        <div className="sheet-footer">
          <button type="button" className="btn-primary" disabled={busy || !text.trim()} onClick={() => void save()}>
            Save
          </button>
        </div>
      </dialog>
    </div>
  );
}
