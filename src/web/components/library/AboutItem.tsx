import { useState, type ReactNode } from 'react';
import type { LibraryEntry, LibraryItem } from '../../../shared/library.js';
import type { Cast } from '../../../shared/workflows.js';
import { AGENT_META, joinNames } from '../../lib/format.js';
import { KIND_NAMES, describeAmount, describeCast, describeNeeds } from '../../lib/library.js';
import type { LibraryNotes } from '../../lib/use-library-notes.js';
import { MarkdownView } from '../MarkdownView.js';
import { CopyIcon, EditIcon, TrashIcon } from '../Icons.js';
import { NoteField } from './NoteField.js';

interface AboutItemProps {
  entry: LibraryEntry;
  notes: LibraryNotes;
  /** Who would do which step of a workflow now. */
  cast: Cast;
  onUse: () => void;
  /** Uses it with its example. */
  onExample: () => void;
  onEdit: () => void;
  onCopy: () => void;
  /** Back to the original, or gone when it is an own one. */
  onRemove: () => void;
  onKeepMine: () => void;
}

/** What is longer than about six lines is folded. */
const FOLDED_CHARS = 280;

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="about-part">
      <h3 className="field-label">{title}</h3>
      {children}
    </section>
  );
}

function Folded({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const isLong = text.length > FOLDED_CHARS || text.split('\n').length > 6;
  return (
    <>
      <div className={isLong && !open ? 'about-sample is-folded' : 'about-sample'}>
        <MarkdownView content={text} />
      </div>
      {isLong && (
        <button type="button" className="btn-ghost about-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}

function describeWhoDoesIt({ kind, steps, prefer }: LibraryItem, cast: Cast): string {
  if (steps) {
    const who = describeCast(steps, cast);
    return who ? `${who.charAt(0).toUpperCase()}${who.slice(1)}.` : 'No agent is ready to answer.';
  }
  const best = prefer.length > 0 ? ` Best with ${joinNames(prefer.map((id) => AGENT_META[id].name), 'or')}.` : '';
  return `${kind === 'schedule' ? 'Whoever has room.' : 'Whoever answers here.'}${best}`;
}

/** The words of the original, for the owner to compare them with their own. */
function Newer({ original, onRemove, onKeepMine }: { original: LibraryItem } & Pick<AboutItemProps, 'onRemove' | 'onKeepMine'>) {
  const [looking, setLooking] = useState(false);
  const words = original.steps?.map((step) => `**${step.title}**\n\n${step.text}`).join('\n\n') ?? original.text;
  return (
    <div className="library-notice" role="status">
      <p>The original has changed since you changed yours.</p>
      {looking && (
        <div className="about-sample">
          <MarkdownView content={words} />
        </div>
      )}
      <div className="turn-followups">
        {looking ? (
          <button type="button" className="btn-secondary" onClick={onRemove}>
            Back to the original
          </button>
        ) : (
          <button type="button" className="btn-secondary" onClick={() => setLooking(true)}>
            Look at it
          </button>
        )}
        <button type="button" className="btn-secondary" onClick={onKeepMine}>
          Keep mine
        </button>
      </div>
    </div>
  );
}

/** What a thing of the library asks for and gives, and what the owner can do with it. */
export function AboutItem(props: AboutItemProps) {
  const { entry, notes, cast, onUse, onExample, onEdit, onCopy, onRemove, onKeepMine } = props;
  const { item, from, changed, newerOriginal, original } = entry;
  const isTask = item.kind === 'schedule';
  return (
    <>
      <div className="sheet-body">
        <p className="about-line">
          {item.card}
          <span className="option-card-desc">
            {[KIND_NAMES[item.kind], item.steps && describeAmount(item.steps, cast)].filter(Boolean).join(' · ')}
          </span>
        </p>

        {newerOriginal && original ? (
          <Newer original={original} onRemove={onRemove} onKeepMine={onKeepMine} />
        ) : (
          changed && (
            <div className="library-notice">
              <p>You changed the words. Updates of AI-Collab do not touch them.</p>
              <button type="button" className="btn-secondary" onClick={onRemove}>
                Back to the original
              </button>
            </div>
          )
        )}

        <Part title="You give">
          <p>{item.ask}</p>
          {item.example && !isTask && (
            <button type="button" className="btn-secondary" onClick={onExample}>
              Put the example in the box
            </button>
          )}
        </Part>
        {item.sample && (
          <Part title="You get">
            <Folded text={item.sample} />
          </Part>
        )}
        <Part title="Who">
          <p>{describeWhoDoesIt(item, cast)}</p>
          {from === 'app' && !changed && <p className="option-card-desc">Tried with Claude models only so far.</p>}
        </Part>
        <Part title="Needs">
          <p>{describeNeeds(item, isTask ? 'Nothing.' : 'Nothing. Paste a text and go.')}</p>
        </Part>

        <NoteField entry={entry} notes={notes} />

        <div className="about-acts">
          <button type="button" className="btn-secondary" onClick={onEdit}>
            <EditIcon />
            See and change every word
          </button>
          <button type="button" className="btn-secondary" onClick={onCopy}>
            <CopyIcon />
            Make a copy
          </button>
          {from === 'own' && (
            <button type="button" className="btn-ghost danger" onClick={onRemove}>
              <TrashIcon />
              Delete
            </button>
          )}
        </div>
      </div>
      <div className="sheet-footer">
        <button type="button" className="btn-primary" onClick={onUse}>
          {isTask ? 'Set it up' : 'Use it'}
        </button>
      </div>
    </>
  );
}
