import { useRef, useState } from 'react';
import { allowChangesCommand } from '../../shared/access.js';
import type { ChangeSet } from '../../shared/changes.js';
import { formatMoment } from '../../shared/wording.js';
import { describeBlocked, filesPerAgent, isGood, isWaiting } from '../lib/changes.js';
import { AGENT_META } from '../lib/format.js';
import { formatCount } from '../lib/work.js';
import { AgentMark } from './AgentMark.js';
import { CheckIcon, EditIcon, RetryIcon, WarningIcon } from './Icons.js';
import { SecondTap } from './SecondTap.js';

type Problem = Promise<string | null>;

export interface ChangeCardActions {
  onOpenChanges: (setId: string) => void;
  /** They return what went wrong, or null. */
  onUndoChanges: (setId: string) => Problem;
  onRecoverChanges: (setId: string) => Problem;
}

interface ChangesCardProps extends ChangeCardActions {
  set: ChangeSet;
  /** Other files of the same answer were applied already. */
  isRest: boolean;
  /** False without the Mac: only what was saved here can be shown. */
  online: boolean;
}

function titleOf(set: ChangeSet, isRest: boolean): string {
  const files = formatCount(set.files.length, 'file');
  const when = formatMoment(set.decidedAt ?? set.createdAt);
  switch (set.status) {
    case 'open':
      if (isRest) return `${files} ${set.files.length === 1 ? 'is' : 'are'} still waiting`;
      return `${files} changed in a copy of “${set.folder}”`;
    case 'applying':
      return `Writing ${files} to “${set.folder}”`;
    case 'applied':
      return `Applied to “${set.folder}” at ${when} · ${files}`;
    case 'undoing':
      return `Putting ${files} back in “${set.folder}”`;
    case 'undone':
      return `Undone at ${when} · ${files}`;
  }
}

/** What happened when the Mac stopped in the middle of writing. */
export function ChangesNote({ set }: { set: ChangeSet }) {
  if (!set.note) return null;
  const { what, files } = set.note;
  return (
    <div className="notice-box" role="status">
      <span>
        {what === 'stuck'
          ? 'The Mac stopped in the middle and the folder cannot be reached.'
          : what === 'put_back'
            ? set.status === 'applied'
              ? 'The Mac stopped in the middle of the undo. The changes are still in your folder.'
              : 'The Mac stopped in the middle. Everything was put back.'
            : 'This was ended on the Mac.'}
      </span>
      {files.length > 0 && (
        <span>
          {what === 'put_back'
            ? 'Only these files stayed as they are, because somebody changed them meanwhile: '
            : 'These files may be half done: '}
          {files.join(', ')}
        </span>
      )}
    </div>
  );
}

export function ChangesBlocked({ set }: { set: ChangeSet }) {
  const why = describeBlocked(set);
  if (!why) return null;
  return (
    <p className="changes-blocked" role="status">
      {why} {set.blocked === 'folder_closed' && <code>{allowChangesCommand(set.folder)}</code>}
    </p>
  );
}

/** Below an answer: what waits for the owner, or what became of it. */
export function ChangesCard({
  set,
  isRest,
  online,
  onOpenChanges,
  onUndoChanges,
  onRecoverChanges,
}: ChangesCardProps) {
  const cardRef = useRef<HTMLElement | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const files = formatCount(set.files.length, 'file');
  const open = set.status === 'open';
  const good = set.files.filter(isGood).length;
  const waiting = set.files.filter(isWaiting).length;
  const stuck = set.note?.what === 'stuck';

  const run = (act: (setId: string) => Problem) => {
    setAsking(false);
    setBusy(true);
    setProblem(null);
    void act(set.id)
      .then(setProblem)
      .finally(() => {
        setBusy(false);
        // The button that was pressed is gone, and the card says what happened.
        if (document.activeElement === document.body) cardRef.current?.focus({ preventScroll: true });
      });
  };

  return (
    <section
      ref={cardRef}
      id={`changes-${set.id}`}
      tabIndex={-1}
      className={open ? 'changes-card waiting' : 'changes-card'}
      aria-label={titleOf(set, isRest)}
    >
      <h3 className="changes-card-title">
        {set.status === 'applied' ? <CheckIcon size={18} /> : stuck ? <WarningIcon size={18} /> : <EditIcon size={18} />}
        <span>{titleOf(set, isRest)}</span>
      </h3>

      {open && (
        <>
          {!isRest && (
            <ul className="changes-agents" aria-label="Files per agent">
              {filesPerAgent(set.files).map(({ agent, files: count }) => (
                <li key={agent}>
                  <AgentMark agentId={agent} size={22} />
                  <span>
                    {AGENT_META[agent].name} {count}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="option-card-desc">
            {isRest ? 'They are not in your folder yet.' : 'Nothing in your folder has changed yet.'}
            {good > 0 && ` You said Good to ${good} of ${set.files.length}.`}
            {good > 0 && waiting === 0 && ' They can be applied now.'}
          </p>
        </>
      )}
      {set.status === 'undone' && (
        <p className="option-card-desc">
          {set.files.length === 1
            ? `This file in “${set.folder}” is as it was before.`
            : `These files in “${set.folder}” are as they were before.`}
        </p>
      )}

      <ChangesNote set={set} />
      {online && (open || set.status === 'applied') && set.blocked !== 'working' && <ChangesBlocked set={set} />}
      {open && set.blocked === 'working' && <p className="option-card-desc">Agents are still working.</p>}
      {problem && (
        <p className="changes-problem" role="alert">
          {problem}
        </p>
      )}

      {!online ? (
        open && <p className="option-card-desc">You can look at them when your Mac can be reached.</p>
      ) : asking && set.canUndo ? (
        <SecondTap
          question={`Put ${files} back as ${set.files.length === 1 ? 'it was' : 'they were'} before?`}
          yes="Yes, undo"
          onNo={() => {
            setAsking(false);
            cardRef.current?.focus({ preventScroll: true });
          }}
          onYes={() => run(onUndoChanges)}
        >
          Your folder “{set.folder}” changes at once.
        </SecondTap>
      ) : (
        <div className="changes-card-buttons">
          {open && (
            <button type="button" className="btn-primary" onClick={() => onOpenChanges(set.id)}>
              Look at the changes
            </button>
          )}
          {set.status === 'applied' && set.canUndo && (
            <>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || set.blocked !== null}
                onClick={() => setAsking(true)}
              >
                {busy ? 'Putting them back…' : 'Undo'}
              </button>
              <button type="button" className="btn-ghost" onClick={() => onOpenChanges(set.id)}>
                See what changed
              </button>
            </>
          )}
          {stuck && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => run(onRecoverChanges)}>
              <RetryIcon size={16} />
              {busy ? 'Trying…' : 'Try again'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
