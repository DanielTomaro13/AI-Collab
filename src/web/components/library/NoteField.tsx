import { useId } from 'react';
import { LIBRARY_LIMITS, type LibraryEntry } from '../../../shared/library.js';
import type { LibraryNotes, NoteState } from '../../lib/use-library-notes.js';

const STATE_WORDS: Record<Exclude<NoteState, object | 'asks'>, string> = {
  typing: '',
  saved: 'Saved',
  offline: 'Not saved: your Mac cannot be reached. It stays here until it can.',
};

/** "Your two lines". They save themselves. */
export function NoteField({ entry, notes }: { entry: LibraryEntry; notes: LibraryNotes }) {
  const id = useId();
  const text = notes.textOf(entry);
  const state = notes.stateOf(entry);
  const says = !state || state === 'asks' ? '' : typeof state === 'object' ? `Not saved: ${state.problem}` : STATE_WORDS[state];
  return (
    <div className="field-group">
      <label htmlFor={id} className="field-label">
        Your two lines
      </label>
      <textarea
        id={id}
        rows={3}
        className="library-words"
        maxLength={LIBRARY_LIMITS.note}
        placeholder="What should it always know? For example: I run a small bakery. British spelling."
        value={text}
        onChange={(e) => notes.type(entry, e.target.value)}
      />
      {state === 'asks' && (
        <div className="library-notice" role="alert">
          <p>
            {entry.note ? `Another device has saved this meanwhile: “${entry.note}”` : 'Another device has emptied this meanwhile.'}
          </p>
          <div className="turn-followups">
            <button type="button" className="btn-secondary" onClick={() => notes.decide(entry, true)}>
              Keep mine
            </button>
            <button type="button" className="btn-secondary" onClick={() => notes.decide(entry, false)}>
              Take the other one
            </button>
          </div>
        </div>
      )}
      <p className="option-card-desc library-state" role="status">
        {says}
      </p>
    </div>
  );
}
