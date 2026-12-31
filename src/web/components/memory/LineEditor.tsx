import { useContext, useEffect, useId, useRef, useState } from 'react';
import { TOO_LONG, tidyLine } from '../../../shared/memory.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { choicesFor, countOf, sayWhoGetsIt } from '../../lib/memory.js';

export interface LineWords {
  text: string;
  agent: ProviderId | null;
}

interface LineEditorProps {
  /** What is being written, for whoever cannot see where the editor stands. */
  label: string;
  /** What it begins with. */
  text: string;
  agent: ProviderId | null;
  /** For whom it can be. */
  providers: ProviderHealth[];
  /** A text to take something from, above the field. */
  quote?: string | null;
  saveWord?: 'Save' | 'Remember';
  /** Resolves to a sentence for below the field when it was not saved. */
  onSave: (line: LineWords) => Promise<string | null>;
  onCancel: () => void;
  onDelete?: () => Promise<void>;
}

const hasTouch = (): boolean => window.matchMedia?.('(pointer: coarse)').matches ?? false;

/** One thing to remember: the sentence, and for whom it is. */
export function LineEditor({
  label,
  text: first,
  agent: firstFor,
  providers,
  quote,
  saveWord = 'Save',
  onSave,
  onCancel,
  onDelete,
}: LineEditorProps) {
  const { online } = useContext(MemoryHere);
  const id = useId();
  const formRef = useRef<HTMLFormElement | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const [text, setText] = useState(first);
  const [agent, setAgent] = useState(firstFor);
  const busy = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const field = fieldRef.current;
    formRef.current?.scrollIntoView?.({ block: 'nearest' });
    // The keyboard of a phone would cover the rest, and often only the choice below changes.
    if (first !== '' && hasTouch()) return formRef.current?.focus({ preventScroll: true });
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(field.value.length, field.value.length);
    // Only when it opens: `first` stays the same.
  }, [first]);

  const count = countOf(text);
  const canSave = online && tidyLine(text) !== '' && !count?.isTooLong;
  const act = async (work: () => Promise<string | null>) => {
    if (busy.current) return;
    busy.current = true;
    setProblem(await work());
    busy.current = false;
  };
  const save = () => {
    if (canSave) void act(() => onSave({ text: tidyLine(text), agent }));
  };
  const hint = sayWhoGetsIt(agent, providers);

  return (
    <form
      ref={formRef}
      className="line-editor"
      aria-label={label}
      tabIndex={-1}
      data-unsent={text !== first || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      {quote && <blockquote className="line-editor-quote">{quote}</blockquote>}
      <div className="field-group">
        <label htmlFor={id} className="field-label">
          What should they remember?
        </label>
        <textarea
          ref={fieldRef}
          id={id}
          rows={2}
          className="line-editor-field"
          enterKeyHint="done"
          aria-describedby={`${id}-hint ${id}-count`}
          aria-invalid={count?.isTooLong || undefined}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // It is one line, so a new one has no meaning in it.
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            save();
          }}
        />
        <p id={`${id}-count`} className={count?.isTooLong ? 'line-editor-count is-problem' : 'line-editor-count'} hidden={!count}>
          {count?.words}
        </p>
        <p id={`${id}-hint`} className="option-card-desc">
          {count?.isTooLong ? TOO_LONG : 'One short sentence. Longer instructions belong in a role or skill in the Library.'}
        </p>
      </div>

      <fieldset className="choice-list line-editor-for" aria-describedby={hint ? `${id}-who` : undefined}>
        <legend className="field-label">For</legend>
        {choicesFor(providers, firstFor).map((one) => (
          <label key={one ?? 'all'} className="choice-row">
            <input type="radio" name={`${id}-for`} checked={agent === one} onChange={() => setAgent(one)} />
            <span className="choice-row-text">
              <span className="option-card-title">{one ? <>Only <bdi>{agentName(one)}</bdi></> : 'All AIs'}</span>
            </span>
          </label>
        ))}
        {hint && (
          <p id={`${id}-who`} className="option-card-desc">
            {hint}
          </p>
        )}
      </fieldset>

      {problem && (
        <p className="is-problem" role="alert">
          {problem}
        </p>
      )}
      {!online && <p className="option-card-desc">Needs your Mac.</p>}
      <div className="line-editor-buttons">
        <button type="submit" className="btn-primary" disabled={!canSave}>
          {saveWord}
        </button>
        <button type="button" className="btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        {onDelete && (
          <button
            type="button"
            className="btn-ghost danger"
            disabled={!online}
            onClick={() => void act(async () => (await onDelete(), null))}
          >
            Delete
          </button>
        )}
      </div>
    </form>
  );
}
