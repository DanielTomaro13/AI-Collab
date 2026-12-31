import { useContext, useId, useRef, useState } from 'react';
import type { MemorySuggestion } from '../../../shared/memory.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { generateIdempotencyKey } from '../../lib/api.js';
import { choicesFor, forWhom, sayWhoGetsIt } from '../../lib/memory.js';
import { LineEditor, type LineWords } from './LineEditor.js';
import type { OpenThread } from './LineList.js';

interface SuggestionCardProps {
  suggestion: MemorySuggestion;
  providers: ProviderHealth[];
  /** Its editor is open. */
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** Away from its conversation the card says where the sentence was written. */
  onOpenThread?: OpenThread;
}

/** A sentence of the owner that waits for a yes or a no. */
export function SuggestionCard({ suggestion, providers, isOpen, onOpen, onClose, onOpenThread }: SuggestionCardProps) {
  const { view, online, answer, save } = useContext(MemoryHere);
  const id = useId();
  const [agent, setAgent] = useState(suggestion.agent);
  const busy = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [ownId] = useState(generateIdempotencyKey);

  /** The owner's own words. Once the suggestion is answered on another device, they become a line of their own. */
  const keepWords = async (line: LineWords): Promise<string | null> => {
    if (view.waiting.some(({ id }) => id === suggestion.id)) {
      const refused = await answer(suggestion.id, { act: 'yes', ...line });
      if (refused !== null) return refused;
    } else {
      const saved = await save(ownId, { ...line, basedOn: null });
      if (!saved.ok) return saved.message;
    }
    onClose();
    return null;
  };

  const say = async (given: { act: 'yes'; agent: ProviderId | null } | { act: 'no' }) => {
    if (busy.current) return;
    busy.current = true;
    setProblem(await answer(suggestion.id, given));
    busy.current = false;
  };

  // Only what reaches somebody outside is said without being asked. The choice itself says who gets it.
  const alsoGoesTo = agent ? null : sayWhoGetsIt(null, providers);
  return (
    <section className="suggestion" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className={onOpenThread ? 'sr-only' : 'suggestion-title'}>
        Remember this for later?
      </h3>
      {!isOpen && (
        <p className="suggestion-words" dir="auto">
          “{suggestion.text}”
        </p>
      )}
      {onOpenThread && (
        <p className="memory-line-from">
          From{' '}
          <button type="button" className="memory-line-thread" onClick={() => onOpenThread(suggestion.threadId)}>
            “<bdi>{suggestion.threadTitle}</bdi>”
          </button>
        </p>
      )}
      {isOpen ? (
        <LineEditor
          label="Change it, then remember it"
          text={suggestion.text}
          agent={agent}
          providers={providers}
          saveWord="Remember"
          onSave={keepWords}
          onCancel={onClose}
        />
      ) : (
        <>
          <div className="suggestion-acts">
            <select
              className="suggestion-for"
              aria-label="For whom"
              value={agent ?? ''}
              disabled={!online}
              onChange={(e) => setAgent((e.target.value || null) as ProviderId | null)}
            >
              {choicesFor(providers, suggestion.agent).map((one) => (
                <option key={one ?? 'all'} value={one ?? ''}>
                  {forWhom(one)}
                </option>
              ))}
            </select>
            <div className="suggestion-buttons">
              <button type="button" className="btn-secondary" disabled={!online} onClick={() => void say({ act: 'yes', agent })}>
                Remember
              </button>
              <button type="button" className="btn-ghost" disabled={!online} onClick={onOpen}>
                Change
              </button>
              <button type="button" className="btn-ghost" disabled={!online} onClick={() => void say({ act: 'no' })}>
                No
              </button>
            </div>
          </div>
          {alsoGoesTo && <p className="option-card-desc">{alsoGoesTo}</p>}
          {problem && (
            <p className="is-problem" role="alert">
              {problem}
            </p>
          )}
          {!online && <p className="option-card-desc">Needs your Mac.</p>}
        </>
      )}
    </section>
  );
}
