import { useEffect, useRef, useState } from 'react';
import { CloseIcon } from './Icons.js';

const BRIEF_TEMPLATE = `## Goal & Constraints
- 

## Locked Decisions
- 

## Open Questions
- 

## Working Plan
- 
`;

const MAX_BRIEF_CHARS = 6000;

interface BriefSheetProps {
  open: boolean;
  briefMd: string;
  previousBriefMd: string | null;
  saving: boolean;
  onClose: () => void;
  onSave: (briefMd: string) => Promise<void>;
  onUndoLastPatch: () => Promise<void>;
}

export function BriefSheet({
  open,
  briefMd,
  previousBriefMd,
  saving,
  onClose,
  onSave,
  onUndoLastPatch,
}: BriefSheetProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [draft, setDraft] = useState(briefMd);

  useEffect(() => {
    setDraft(briefMd);
  }, [briefMd, open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSave = async () => {
    await onSave(draft.slice(0, MAX_BRIEF_CHARS));
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="brief-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="brief-sheet-title" className="sheet-title">
          Room Brief &amp; Decision Ledger
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close Room Brief">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <p className="option-card-desc">
          Injected read-only ahead of every turn so all 3 agents stay aligned on goals, constraints,
          and locked decisions.
        </p>

        <div className="field-group">
          <div className="field-label">
            <span>Markdown Brief</span>
            <span>
              {draft.length} / {MAX_BRIEF_CHARS}
            </span>
          </div>
          <textarea
            className="field-textarea"
            maxLength={MAX_BRIEF_CHARS}
            value={draft}
            placeholder={BRIEF_TEMPLATE}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Room Brief Markdown"
          />
        </div>

        <div className="turn-followups">
          {!draft.trim() && (
            <button
              type="button"
              className="pill-btn"
              onClick={() => setDraft(BRIEF_TEMPLATE)}
            >
              Insert 4-Heading Template
            </button>
          )}
          {previousBriefMd !== null && (
            <button
              type="button"
              className="pill-btn"
              disabled={saving}
              onClick={() => void onUndoLastPatch()}
            >
              Undo Last Brief Patch
            </button>
          )}
        </div>
      </div>

      <div className="sheet-footer">
        <button type="button" className="btn-secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving…' : 'Save Brief'}
        </button>
      </div>
    </dialog>
  );
}
