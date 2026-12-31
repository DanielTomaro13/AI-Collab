import { useContext, useRef, useState } from 'react';
import { MEMORY_FILE_NAME } from '../../../shared/memory.js';
import type { ProviderHealth } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { memoryApi } from '../../lib/api-memory.js';
import { askToForget, forWhom, groupLines, sayNoes } from '../../lib/memory.js';
import { saveText } from '../../lib/save-file.js';
import { useKeptOpen } from '../../lib/use-kept-open.js';
import { SwitchRow } from '../Choices.js';
import { SecondTap } from '../SecondTap.js';
import { AddLine } from './AddLine.js';
import { Fill } from './Fill.js';
import { LineList, useReadingPlace, type OpenThread } from './LineList.js';
import { NotThere } from './NotThere.js';
import { SuggestionCard } from './SuggestionCard.js';

export interface MemoryPageProps {
  /** For whom a line can be. */
  providers: ProviderHealth[];
  /** To the conversation, and to the message in it, that a line comes from. */
  onOpenThread: OpenThread;
}

/** The page "Remembered": everything that is remembered, and what waits for a yes. The lines are in `MemoryHere`. */
export function MemoryPage({ providers, onOpenThread }: MemoryPageProps) {
  const { loaded, online } = useContext(MemoryHere);
  return (
    <div className="memory-page">
      <p className="settings-intro">These lines go along in every conversation, unless “Use what is known about me” is off there. That switch is under “About you”.</p>
      {!loaded ? (
        <NotThere />
      ) : (
        <>
          {!online && (
            <p className="option-card-desc" role="status">
              Your Mac cannot be reached, so nothing can be changed now.
            </p>
          )}
          <Everything providers={providers} onOpenThread={onOpenThread} />
        </>
      )}
    </div>
  );
}

function Everything({ providers, onOpenThread }: MemoryPageProps) {
  const { view } = useContext(MemoryHere);
  const lines = useKeptOpen(view.lines);
  const waiting = useKeptOpen(view.waiting);
  const { placeRef, onClosed } = useReadingPlace(view.lines.length + view.waiting.length);

  return (
    <div ref={placeRef} className="memory-page" tabIndex={-1}>
      {waiting.shown.length > 0 && (
        <section className="memory-section">
          <h3>Do you want to keep this?</h3>
          {waiting.shown.map((one) => (
            <SuggestionCard
              key={one.id}
              suggestion={one}
              providers={providers}
              isOpen={waiting.isOpen(one.id)}
              onOpen={() => waiting.open(one)}
              onClose={() => waiting.close(one.id)}
              onOpenThread={onOpenThread}
            />
          ))}
        </section>
      )}

      <Fill lines={view.lines} />
      {lines.shown.length === 0 && (
        <p className="option-card-desc">
          Nothing yet. Write something here, or tap <strong>Remember this</strong> on a message of yours.
        </p>
      )}
      {groupLines(lines.shown).map((group) => (
        <section key={group.agent ?? 'all'} className="settings-card memory-section">
          <h3 className="card-heading">{forWhom(group.agent)}</h3>
          <LineList lines={group.lines} kept={lines} providers={providers} onOpenThread={onOpenThread} onClosed={onClosed} />
        </section>
      ))}
      <AddLine agent={null} providers={providers} />

      <Suggests />
      {view.lines.length > 0 && <TakeOrForget providers={providers} onForgotten={lines.closeAll} />}
    </div>
  );
}

/** Whether the app may ask after an answer. Off until the owner switches it on. */
function Suggests() {
  const { view, online, setSuggests, askAgain } = useContext(MemoryHere);
  // A second tap waits for the first one. A button that switched itself off meanwhile would lose the focus.
  const busy = useRef(false);
  const act = (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    void work().finally(() => (busy.current = false));
  };
  return (
    <div className="memory-suggests">
      <SwitchRow
        title="Suggest things to remember"
        hint="After an answer, the app can ask whether to keep something you wrote. No extra question to an AI."
        checked={view.suggests}
        disabled={!online}
        onChange={(on) => act(() => setSuggests(on))}
      />
      {view.refused > 0 && (
        <div className="settings-row">
          <span className="option-card-desc">{sayNoes(view.refused)}</span>
          <button type="button" className="pill-btn" disabled={!online} onClick={() => act(askAgain)}>
            Ask me again
          </button>
        </div>
      )}
    </div>
  );
}

function TakeOrForget({ providers, onForgotten }: { providers: ProviderHealth[]; onForgotten: () => void }) {
  const { view, online, clear } = useContext(MemoryHere);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState('');

  const saveFile = async () => {
    setSaving(true);
    setSaid('');
    try {
      if (await saveText(MEMORY_FILE_NAME, await memoryApi.file())) setSaid('Saved in your downloads.');
    } catch {
      setSaid('Could not save it. Try again.');
    }
    setSaving(false);
  };

  if (asking) {
    const { question, stays } = askToForget(view.lines.length, view.waiting.length, providers);
    return (
      <SecondTap
        question={question}
        yes="Forget everything"
        danger
        onNo={() => setAsking(false)}
        onYes={() => {
          setAsking(false);
          void clear().then(onForgotten);
        }}
      >
        {stays}
      </SecondTap>
    );
  }
  return (
    <div>
      <div className="memory-foot">
        <button type="button" className="btn-ghost" disabled={!online || saving} onClick={() => void saveFile()}>
          Save as a file
        </button>
        <button type="button" className="btn-ghost danger" disabled={!online} onClick={() => setAsking(true)}>
          Forget everything
        </button>
      </div>
      <p className="option-card-desc" role="status">
        {said}
      </p>
    </div>
  );
}
