import { useEffect, useState } from 'react';
import { readUnsavedBrief, writeUnsavedBrief } from '../lib/drafts.js';
import { useSheet } from '../lib/hooks.js';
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

export const MAX_BRIEF_CHARS = 6000;

interface BriefSheetProps {
  open: boolean;
  threadId: string | null;
  briefMd: string;
  previousBriefMd: string | null;
  saving: boolean;
  onClose: () => void;
  /** Resolves to whether it was saved. */
  onSave: (briefMd: string) => Promise<boolean>;
  onUndoLastPatch: () => Promise<void>;
}

export function BriefSheet({
  open,
  threadId,
  briefMd,
  previousBriefMd,
  saving,
  onClose,
  onSave,
  onUndoLastPatch,
}: BriefSheetProps) {
  const dialogRef = useSheet(open);
  /** What the owner changed and has not saved. It waits here when the sheet closes by accident. */
  const [edited, setEdited] = useState<string | null>(null);
  const draft = edited ?? briefMd;
  const tooMany = draft.length - MAX_BRIEF_CHARS;

  useEffect(() => {
    if (open) setEdited(threadId ? readUnsavedBrief(threadId) : null);
  }, [open, threadId]);

  const setDraft = (text: string | null) => {
    const next = text === briefMd ? null : text;
    setEdited(next);
    if (threadId) writeUnsavedBrief(threadId, next);
  };

  const handleSave = async () => {
    if (!(await onSave(draft))) return;
    setDraft(null);
    onClose();
  };

  const handleCancel = () => {
    setDraft(null);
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
          Room Brief
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close Room Brief">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <p className="option-card-desc">
          Every agent reads this before each answer. Write down the goal, the rules and what you
          have already decided.
        </p>

        <div className="field-group">
          <div className="field-label">
            <span>What the agents should know</span>
            <span>
              {draft.length} / {MAX_BRIEF_CHARS}
            </span>
          </div>
          <textarea
            className="field-textarea"
            value={draft}
            placeholder={BRIEF_TEMPLATE}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Room Brief"
            aria-invalid={tooMany > 0}
          />
          {tooMany > 0 && (
            <p className="attachment-warning" role="status">
              That is {tooMany} characters too many. Shorten it, then save.
            </p>
          )}
          {edited !== null && (
            <p className="option-card-desc" role="status">
              Not saved yet. The agents still read the text from before.
            </p>
          )}
        </div>

        <div className="turn-followups">
          {!draft.trim() && (
            <button
              type="button"
              className="pill-btn"
              onClick={() => setDraft(BRIEF_TEMPLATE)}
            >
              Start with headings
            </button>
          )}
          {previousBriefMd !== null && (
            <button
              type="button"
              className="pill-btn"
              disabled={saving}
              onClick={() => {
                setDraft(null);
                void onUndoLastPatch();
              }}
            >
              Undo the last addition
            </button>
          )}
        </div>
      </div>

      <div className="sheet-footer">
        <button type="button" className="btn-secondary" onClick={handleCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={saving || tooMany > 0}
          onClick={() => void handleSave()}
        >
          {saving ? 'Saving…' : 'Save Brief'}
        </button>
      </div>
    </dialog>
  );
}
