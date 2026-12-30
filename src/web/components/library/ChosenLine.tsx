import type { ReactNode } from 'react';
import type { LibraryEntry, LibraryKind, Wish } from '../../../shared/library.js';
import { sayProblem } from '../../../shared/library-words.js';
import { isBuiltIn, type ProviderId } from '../../../shared/types.js';
import { nameAgents } from '../../../shared/wording.js';
import { tooFewAgents, type Cast } from '../../../shared/workflows.js';
import { describeAmount, describeCast, wishName } from '../../lib/library.js';
import type { Chosen } from '../../lib/use-library.js';

interface ChosenLineProps {
  entries: LibraryEntry[];
  chosen: Chosen;
  /** Who does which step, when a workflow is chosen. */
  cast: Cast | null;
  ready: ProviderId[];
  /** Why the workflow cannot begin. */
  problem?: string | null;
  /** Who may answer the next message. */
  agents: ProviderId[];
  /** What is switched on in this conversation. */
  has: (wish: Wish) => boolean;
  onSwitchOn: (wish: Wish) => void;
  onAbout: (id: string) => void;
  onKeep: (id: string) => void;
  onTakeOff: (id: string) => void;
}

interface Row {
  kind: LibraryKind;
  id: string;
  name: string;
  /** How long it counts, or who does what. */
  says: string;
  /** Why it cannot go along. */
  problem?: string | null;
  canStay?: boolean;
  /** Its page can be opened. */
  isKnown: boolean;
}

function rowsOf(
  { role, skills, workflow, isNew }: Chosen,
  { entries, cast, ready, problem }: Pick<ChosenLineProps, 'entries' | 'cast' | 'ready' | 'problem'>,
): Row[] {
  const saysOf = (staysOn: boolean) =>
    workflow ? 'rests for this message' : staysOn ? 'stays on in this conversation' : 'for your next message';
  const isKnown = (kind: LibraryKind, id: string) => entries.some(({ item }) => item.kind === kind && item.id === id);
  const row = (kind: LibraryKind, { id, name }: { id: string; name: string }, says: string, hasCopy: boolean): Row => ({
    kind,
    id,
    name,
    says,
    isKnown: isKnown(kind, id),
    problem: hasCopy || isKnown(kind, id) ? null : sayProblem('gone'),
  });
  const rows = role ? [row('role', role, saysOf(true), !isNew)] : [];
  for (const { staysOn, ...skill } of skills) {
    rows.push({ ...row('skill', skill, saysOf(staysOn), staysOn && !isNew), canStay: !staysOn && !workflow });
  }
  if (!workflow || !cast) return rows;
  const { id, title, steps = [] } = workflow.item;
  const tooFew = problem ?? tooFewAgents(workflow.item, ready);
  const says = [tooFew ? '' : describeCast(steps, cast), describeAmount(steps, cast)].filter(Boolean).join(' · ');
  const own = row('workflow', { id, name: title }, says, false);
  return [{ ...own, problem: own.problem ?? tooFew }, ...rows];
}

/** What the chosen things wish for and do not have here. A need comes before what only helps. */
function missingWishes(rows: Row[], entries: LibraryEntry[], has: (wish: Wish) => boolean): { wish: Wish; isNeed: boolean }[] {
  const items = rows
    .filter(({ says }) => says !== 'rests for this message')
    .flatMap(({ kind, id }) => entries.filter(({ item }) => item.kind === kind && item.id === id).map(({ item }) => item));
  const needs = new Set(items.flatMap((item) => item.needs));
  const helps = new Set(items.flatMap((item) => item.helps).filter((wish) => !needs.has(wish)));
  return [...[...needs].map((wish) => ({ wish, isNeed: true })), ...[...helps].map((wish) => ({ wish, isNeed: false }))].filter(
    ({ wish }) => !has(wish),
  );
}

function Line({ children, buttons }: { children: ReactNode; buttons: ReactNode }) {
  return (
    <div className="chosen-row">
      <p className="chosen-text" role="status">
        {children}
      </p>
      <div className="chosen-buttons">{buttons}</div>
    </div>
  );
}

/** A button that is gone once it was tapped, or whose sheet gives the focus back to a line that is gone. */
function LastTap({ label, name, onTap }: { label: string; name?: string; onTap: () => void }) {
  return (
    <button
      type="button"
      className="btn-ghost"
      aria-label={name}
      onClick={() => {
        // Not the message box, which would bring up the keyboard of a phone.
        document.querySelector<HTMLElement>('.mode-pill-btn')?.focus({ preventScroll: true });
        onTap();
      }}
    >
      {label}
    </button>
  );
}

/** Says above the message box what is chosen, and nothing when nothing is. */
export function ChosenLine({ entries, chosen, cast, ready, problem: whyNot, agents, has, onSwitchOn, onAbout, onKeep, onTakeOff }: ChosenLineProps) {
  const rows = rowsOf(chosen, { entries, cast, ready, problem: whyNot });
  if (rows.length === 0) return null;
  /** To switch it on would change nothing: linked AIs only get files, as text. */
  const isInVain = (wish: Wish) => wish !== 'folder' && agents.length > 0 && !agents.some(isBuiltIn);
  const missing = missingWishes(rows, entries, has).filter(({ wish, isNeed }) => isNeed || !isInVain(wish));
  return (
    <section className="chosen" aria-label="Chosen for your message">
      {rows.map(({ kind, id, name, says, problem, canStay, isKnown }) => (
        <Line
          key={`${kind}/${id}`}
          buttons={
            <>
              {isKnown && (
                <button type="button" className="btn-ghost" aria-label={`About ${name}`} onClick={() => onAbout(id)}>
                  About
                </button>
              )}
              {canStay && !problem && (
                <LastTap label="Keep it on" name={`Keep ${name} on`} onTap={() => onKeep(id)} />
              )}
              <LastTap label="Take off" name={`Take ${name} off`} onTap={() => onTakeOff(id)} />
            </>
          }
        >
          <strong>{name}</strong>
          {says && ` · ${says}`}
          {problem && <span className="chosen-problem">{problem}</span>}
        </Line>
      ))}
      {missing.map(({ wish, isNeed }) => (
        <Line
          key={wish}
          buttons={!isInVain(wish) && <LastTap label={wish === 'folder' ? 'Choose one' : 'Switch it on'} onTap={() => onSwitchOn(wish)} />}
        >
          <span>
            {isNeed ? 'Needs' : 'Works better with'} {wishName(wish)}.{' '}
            {isInVain(wish) ? `${nameAgents(agents)} cannot do that.` : wish === 'folder' ? 'None is chosen here.' : 'It is off here.'}
          </span>
        </Line>
      ))}
    </section>
  );
}
