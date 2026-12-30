import { useEffect, useId, useState } from 'react';
import { LIBRARY_LIMITS, type LibraryItem } from '../../../shared/library.js';
import type { ProviderId } from '../../../shared/types.js';
import { itemProblem } from '../../lib/library.js';
import type { EditedItem } from '../../lib/use-library-sheet.js';
import { StepCards } from './StepCards.js';

interface ItemEditorProps {
  edited: EditedItem;
  ready: ProviderId[];
  linked: ProviderId[];
  /** An imported skill may be longer than one's own. */
  maxText: number;
  /** Resolves to what went wrong, or null when it was saved. */
  onSave: (item: LibraryItem, use: boolean) => Promise<string | null>;
  onCancel: () => void;
}

const WHAT: Record<LibraryItem['kind'], string> = {
  role: 'What should it do?',
  skill: 'How is it made?',
  schedule: 'What should it do each time?',
  workflow: '',
};

const SMALL: Partial<Record<LibraryItem['kind'], string>> = {
  role: 'A role changes how an agent answers. It never lets it use more.',
  skill: 'A skill says how to make something. It never lets an agent use more.',
};

/** Every word of something of the owner, or of one of ours that they change. */
export function ItemEditor({ edited, ready, linked, maxText, onSave, onCancel }: ItemEditorProps) {
  const id = useId();
  const { isNew, progress } = edited;
  // A copy has a sentence already, which may not fit any more once its words are others.
  const hasCard = !isNew || edited.item.card !== '';
  const isBlank = isNew && edited.item.text === '';
  const [item, setItem] = useState(progress.typed ?? edited.item);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (progress.typed) progress.typed = item;
  });
  const change = (patch: Partial<LibraryItem>) => {
    const next = { ...item, ...patch };
    progress.typed = next;
    setProblem(null);
    setItem(next);
  };

  const save = async (use: boolean) => {
    const wrong = itemProblem(item, maxText);
    if (wrong) {
      setProblem(wrong);
      return;
    }
    setSaving(true);
    setProblem(await onSave(item, use));
    setSaving(false);
  };

  return (
    <>
      {/* What is typed after Save would not be saved, so nothing can be typed until it is done. */}
      <div className="sheet-body" inert={saving}>
        <div className="field-group">
          <label htmlFor={`${id}-title`} className="field-label">
            Name
          </label>
          <input
            id={`${id}-title`}
            type="text"
            className="field-input"
            maxLength={LIBRARY_LIMITS.title}
            value={item.title}
            onChange={(e) => change({ title: e.target.value })}
          />
        </div>
        {hasCard && (
          <div className="field-group">
            <label htmlFor={`${id}-card`} className="field-label">
              In one sentence, for the list
            </label>
            <input
              id={`${id}-card`}
              type="text"
              className="field-input"
              maxLength={LIBRARY_LIMITS.line}
              value={item.card}
              onChange={(e) => change({ card: e.target.value })}
            />
          </div>
        )}
        {item.steps ? (
          <StepCards steps={item.steps} ready={ready} linked={linked} onChange={(steps) => change({ steps })} />
        ) : (
          <div className="field-group">
            <label htmlFor={`${id}-text`} className="field-label">
              {WHAT[item.kind]}
              {isBlank && ' Two lines are enough.'}
            </label>
            <textarea
              id={`${id}-text`}
              rows={isBlank ? 5 : 14}
              className="library-words"
              value={item.text}
              onChange={(e) => change({ text: e.target.value })}
            />
          </div>
        )}
        <div className="field-group">
          <label htmlFor={`${id}-ask`} className="field-label">
            What does it ask you?
          </label>
          <input
            id={`${id}-ask`}
            type="text"
            className="field-input"
            maxLength={LIBRARY_LIMITS.line}
            value={item.ask}
            onChange={(e) => change({ ask: e.target.value })}
          />
          <span className="option-card-desc">It stands in the message box until you type.</span>
        </div>
        {SMALL[item.kind] && <p className="option-card-desc">{SMALL[item.kind]}</p>}
      </div>
      <div className="sheet-footer">
        {problem && (
          <p className="attachment-warning team-problem" role="alert">
            {problem}
          </p>
        )}
        <button type="button" className="btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        {item.kind !== 'schedule' && (
          <button type="button" className="btn-secondary" disabled={saving} onClick={() => void save(true)}>
            Save and use
          </button>
        )}
        <button type="button" className="btn-primary" disabled={saving} onClick={() => void save(false)}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </>
  );
}
