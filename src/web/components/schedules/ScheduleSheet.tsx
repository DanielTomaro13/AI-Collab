import { useEffect, useRef, useState } from 'react';
import type { AccessOverview } from '../../../shared/access.js';
import type { LibraryEntry } from '../../../shared/library.js';
import type { ScheduledTask, ScheduleView } from '../../../shared/schedules.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { useSheet } from '../../lib/hooks.js';
import { allowPush, mayAskForPush } from '../../lib/push-offer.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { CloseIcon } from '../Icons.js';
import { ScheduleForm } from './ScheduleForm.js';

/** What the sheet begins with: something from the library, a task to change, or a question of the owner. */
export interface EditedSchedule {
  entry?: LibraryEntry;
  task?: ScheduleView;
  question?: string;
  /** The question came with pictures or files, and they do not come along. */
  hasFiles?: boolean;
  /** What was chosen from the library for the question. It does not come along either. */
  chosen?: string[];
  /** Ids of the connections that were on for the question. Those that a task can use are chosen for it. */
  connections?: string[];
  /** What was typed before the sheet was closed. */
  typed?: ScheduledTask;
}

interface ScheduleSheetProps extends EditedSchedule {
  open: boolean;
  /** What is in the library now. */
  entries: LibraryEntry[];
  access: AccessOverview | null;
  providers: ProviderHealth[];
  /** What is connected, and how this device says yes. */
  services: ConnectionsState | null;
  /** Opens the conversation of the task. */
  onOpenThread: (threadId: string) => void;
  /** Opens the page of an AI, or the list of all of them. */
  onOpenAis: (id?: ProviderId) => void;
  onSaved: () => void;
  onClose: () => void;
  /** Opens the sheet again with what was typed. */
  onEdit: (edited: EditedSchedule) => void;
  onToast: Toast;
}

/** Setting up a scheduled task, and changing it. */
export function ScheduleSheet({ open, ...props }: ScheduleSheetProps) {
  const { entry, task, question, hasFiles, chosen, connections, onClose, onEdit, onToast } = props;
  const dialogRef = useSheet(open, () => document.querySelector<HTMLElement>('.mode-pill-btn'));
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  /** What was typed and not saved yet. */
  const typedRef = useRef<ScheduledTask | null>(null);
  /** The sentence after switching it on, when this device could tell of it as well. */
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    titleRef.current?.focus({ preventScroll: true });
    return () => {
      const typed = typedRef.current;
      typedRef.current = null;
      setDone(null);
      if (!typed) return;
      onToast(`${typed.title.trim() ? `“${typed.title.trim()}”` : 'What you typed'} was not saved.`, {
        actionLabel: 'Put it back',
        durationMs: 8000,
        onAction: () => onEdit({ entry, task, question, hasFiles, chosen, connections, typed }),
      });
    };
    // What it was opened with stays the same until it is closed.
  }, [open]);

  const title = task?.task.title ?? entry?.item.title ?? 'New scheduled task';
  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog schedule-sheet"
      aria-labelledby="schedule-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        // A tap next to the sheet must not throw away what was typed.
        if (e.target === dialogRef.current && !typedRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 ref={titleRef} id="schedule-sheet-title" className="sheet-title" tabIndex={-1}>
          {title}
        </h2>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      {open && done !== null ? (
        <>
          <div className="sheet-body">
            <p className="schedule-done" role="status">
              {done}
            </p>
            <p>Shall this device tell you when a result is there?</p>
          </div>
          <div className="sheet-footer">
            <button type="button" className="btn-secondary" onClick={onClose}>
              Not now
            </button>
            <button type="button" className="btn-primary" onClick={() => void allowPush(onToast).finally(onClose)}>
              Allow notifications
            </button>
          </div>
        </>
      ) : (
        open && (
          <ScheduleForm
            {...props}
            onTyped={(typed) => {
              typedRef.current = typed;
            }}
            onSwitchedOn={(sentence) => {
              if (mayAskForPush()) {
                setDone(sentence);
                titleRef.current?.focus({ preventScroll: true });
                return;
              }
              onToast(sentence);
              onClose();
            }}
          />
        )
      )}
    </dialog>
  );
}
