import { useEffect, useId, useState } from 'react';
import { SCHEDULE_LIMITS, type ScheduleView } from '../../../shared/schedules.js';
import { useSheet } from '../../lib/hooks.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { useTaskActs } from '../../lib/use-task-acts.js';
import { CloseIcon } from '../Icons.js';

export interface EditedWish {
  task: ScheduleView;
  /** What the owner wrote below the result. It may well be the wish. */
  said?: string;
}

interface WishSheetProps {
  /** Null while the sheet is closed. */
  edited: EditedWish | null;
  onClose: () => void;
  onToast: Toast;
}

/** What should be different from now on. It counts for every later result of a task. */
export function WishSheet({ edited, onClose, onToast }: WishSheetProps) {
  const id = useId();
  const open = edited !== null;
  const dialogRef = useSheet(open, () => document.querySelector<HTMLElement>('.next-time, .task-line button'));
  const [text, setText] = useState('');
  const { busy, wish } = useTaskActs({ onToast });
  useEffect(() => setText((edited?.said ?? '').slice(0, SCHEDULE_LIMITS.wishChars)), [edited]);

  const save = async () => {
    if (!edited) return;
    const { task } = edited;
    const now = await wish(task, { add: text });
    if (!now) return;
    onClose();
    const [added] = now.wishes.filter((one) => !task.wishes.includes(one));
    if (!added) return onToast('It knows that already.');
    onToast(`From now on: ${added}`, { actionLabel: 'Undo', durationMs: 8000, onAction: () => void wish(now, { remove: added }) });
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !text) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id={`${id}-title`} className="sheet-title">
          Different next time
        </h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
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
  );
}
