import { useEffect, useRef, useState } from 'react';
import type { ChangedFile, ChangeSet, FileRef } from '../../shared/changes.js';
import { agentName } from '../../shared/wording.js';
import {
  authorsOf,
  countLines,
  describeClash,
  describeFinding,
  describeKind,
  groupNotCopied,
  inGroups,
  inOrder,
  isGood,
  isWaiting,
  MARK_WORDS,
  nameAuthors,
  nextWaiting,
  REASON_WORDS,
  shortName,
  type Misfit,
} from '../lib/changes.js';
import { useSheet } from '../lib/hooks.js';
import { sayTried } from '../lib/projects.js';
import type { LoadRows } from '../lib/use-changes.js';
import { formatCount } from '../lib/work.js';
import { ChangeFileView, NO_MAC } from './ChangeFileView.js';
import { ChangesBlocked, ChangesNote } from './ChangesCard.js';
import { BrokenPanel, ErrorBoundary } from './ErrorBoundary.js';
import { BlockedIcon, CheckIcon, ChevronIcon, CloseIcon, WarningIcon } from './Icons.js';
import { SecondTap } from './SecondTap.js';
import { Said } from './WithCode.js';

interface ChangesSheetProps {
  /** Null while the sheet is closed. */
  set: ChangeSet | null;
  /** The file that is open, or null for the list. */
  path: string | null;
  misfits: Misfit[];
  /** Without the Mac nothing can be loaded or decided. */
  online: boolean;
  loadRows: LoadRows;
  onOpenFile: (path: string | null) => void;
  onClose: () => void;
  onReload: () => void;
  onLook: (file: ChangedFile, keep: boolean) => void;
  /** Both return what went wrong, or null. */
  onApply: (files: FileRef[]) => Promise<string | null>;
  onThrowAway: () => Promise<string | null>;
  onAskForChange: (file: ChangedFile) => void;
  onAskAgain: (file: ChangedFile) => Promise<string | null>;
}

/** Everything that agents want to change in a folder, one file after the other. */
export function ChangesSheet(props: ChangesSheetProps) {
  const { set, path, onOpenFile, onClose } = props;
  const lastId = useRef(set?.id);
  lastId.current = set?.id ?? lastId.current;
  // Once the changes are applied, their card has other buttons and says how to undo it.
  const dialogRef = useSheet(set !== null, () => document.getElementById(`changes-${lastId.current}`));
  const ordered = set ? inOrder(set.files, set.workspace !== undefined) : [];
  const at = ordered.findIndex((file) => file.path === path);
  const file = ordered[at];
  /** Where the list goes on when the owner comes back from a file. */
  const cameFrom = useRef<string | null>(null);
  if (file) cameFrom.current = file.path;
  else if (!set) cameFrom.current = null;

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog changes-dialog"
      aria-label={set ? `Changes to “${set.folder}”` : 'Changes'}
      onCancel={(e) => {
        e.preventDefault();
        if (file) onOpenFile(null);
        else onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      {set && (
        <>
          <div className="sheet-header">
            {file ? (
              <>
                <button type="button" className="pill-btn changes-back" onClick={() => onOpenFile(null)}>
                  <ChevronIcon size={16} />
                  All files
                </button>
                <h2 className="sheet-title changes-place">
                  <span className="sr-only">File </span>
                  {at + 1} of {ordered.length}
                </h2>
              </>
            ) : (
              <h2 className="sheet-title">Changes to “{set.folder}”</h2>
            )}
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <CloseIcon />
            </button>
          </div>
          <ErrorBoundary fallback={<BrokenPanel />} drawn={file ?? set}>
            {file ? (
              <ChangeFileView
                set={set}
                file={file}
                readOnly={set.status !== 'open'}
                online={props.online}
                loadRows={props.loadRows}
                onOutdated={props.onReload}
                onLook={(looked, keep) => {
                  props.onLook(looked, keep);
                  const next = nextWaiting(ordered, looked.path);
                  // After the last answer the list starts at its top, with what can be done now.
                  if (!next) cameFrom.current = null;
                  onOpenFile(next?.path ?? null);
                }}
                onAskForChange={props.onAskForChange}
                onAskAgain={props.onAskAgain}
                onStep={{
                  back: at > 0 ? () => onOpenFile(ordered[at - 1]!.path) : null,
                  on: at < ordered.length - 1 ? () => onOpenFile(ordered[at + 1]!.path) : null,
                }}
              />
            ) : (
              <ChangeList {...props} set={set} ordered={ordered} cameFrom={cameFrom.current} />
            )}
          </ErrorBoundary>
        </>
      )}
    </dialog>
  );
}

function ChangeList({
  set,
  ordered,
  cameFrom,
  misfits,
  online,
  onOpenFile,
  onApply,
  onThrowAway,
}: ChangesSheetProps & { set: ChangeSet; ordered: ChangedFile[]; cameFrom: string | null }) {
  const [asking, setAsking] = useState<'apply' | 'throw_away' | null>(null);
  const [busy, setBusy] = useState<'apply' | 'throw_away' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const openedRef = useRef<HTMLParagraphElement | null>(null);
  useEffect(() => {
    // Coming back from a file, a screen reader starts with how far the owner is.
    openedRef.current?.focus({ preventScroll: true });
    // A long list goes on at that file. The rows are in the order of the files.
    const list = openedRef.current?.closest('.sheet-body');
    const row = list?.querySelectorAll('.change-list-row')[ordered.findIndex((file) => file.path === cameFrom)];
    if (row && row.getBoundingClientRect().bottom > list!.getBoundingClientRect().bottom) {
      row.scrollIntoView({ block: 'center' });
    }
  }, []);

  const open = set.status === 'open';
  const total = ordered.length;
  const good = ordered.filter(isGood);
  const waiting = ordered.filter(isWaiting);
  const answered = total - waiting.length;
  const next = nextWaiting(ordered, null);
  const { close, others, byTools } = inGroups(set.files, set.workspace !== undefined);
  const { added, removed } = countLines(ordered);
  const files = formatCount(good.length, 'file');

  // What was asked about has changed meanwhile, so the question starts again.
  const askedAbout = good.map((file) => file.digest).join();
  useEffect(() => setAsking(null), [askedAbout, set.blocked]);

  /** The buttons of the question are gone, so whoever uses the keyboard goes on from the count. */
  const notNow = () => {
    setAsking(null);
    openedRef.current?.focus({ preventScroll: true });
  };

  const act = (what: 'apply' | 'throw_away', ask: () => Promise<string | null>) => {
    setAsking(null);
    setBusy(what);
    setProblem(null);
    void ask()
      .then(setProblem)
      .finally(() => setBusy(null));
  };

  return (
    <>
      <div className="sheet-body changes-body">
        {open && (
          <p className="changes-untested">
            {/* What a workspace says about itself is a report. Nobody has proved it, so there is no tick here. */}
            {set.workspace ? <Said words={sayTried(set.workspace.tried)} /> : 'Nobody has run or tested this.'}
          </p>
        )}
        <div className="changes-far">
          <p ref={openedRef} tabIndex={-1}>
            <strong>
              {!open
                ? formatCount(total, 'file')
                : waiting.length === 0
                  ? `You have looked at ${total === 1 ? 'the file' : `all ${total} files`}.`
                  : `${answered} of ${formatCount(total, 'file')} looked at`}
            </strong>
          </p>
          {open && total > 1 && <progress max={total} value={answered} aria-hidden="true" />}
          <p className="option-card-desc">
            {formatCount(added, 'line')} added, {removed.toLocaleString('en')} taken out
          </p>
        </div>
        <ChangesNote set={set} />

        {close.length > 0 && (
          <FileList
            title="Look at these closely"
            hint={
              set.workspace && close.some(({ marks }) => marks.includes('starts_programs'))
                ? 'These were written by a computer that reads the internet.'
                : undefined
            }
            files={close}
            open={open}
            online={online}
            onOpenFile={onOpenFile}
          />
        )}
        {others.length > 0 && (
          <FileList
            title={close.length > 0 || byTools.length > 0 ? 'The other files' : 'All files'}
            files={others}
            open={open}
            online={online}
            onOpenFile={onOpenFile}
          />
        )}

        {byTools.length > 0 && (
          <FileList title="Made by tools" files={byTools} open={open} online={online} onOpenFile={onOpenFile} />
        )}

        <Misfits misfits={misfits} />
        <NotInCopy set={set} />
        {open && online && asking !== 'throw_away' && (
          <button
            type="button"
            className="btn-ghost danger changes-throw"
            disabled={busy !== null || set.blocked === 'writing'}
            onClick={() => setAsking('throw_away')}
          >
            {busy === 'throw_away' ? 'Throwing them away…' : total === 1 ? 'Throw it away' : 'Throw everything away'}
          </button>
        )}
      </div>

      {open && (
        <div className="changes-foot">
          {problem && (
            <p className="changes-problem" role="alert">
              {problem}
            </p>
          )}
          {!online ? (
            <p className="option-card-desc">{NO_MAC}</p>
          ) : asking === 'apply' ? (
            <SecondTap
              question={`Apply ${files} to “${set.folder}” on your Mac?`}
              yes={`Yes, apply ${files}`}
              onNo={notNow}
              onYes={() => act('apply', () => onApply(good.map(({ path, digest }) => ({ path, digest }))))}
            >
              Programs that watch this folder use the new files at once. You can undo it afterwards.
              {waiting.length > 0 && ` ${waitingWords(waiting.length)}`}
            </SecondTap>
          ) : asking === 'throw_away' ? (
            <SecondTap
              question={`Throw away ${total === 1 ? 'this change' : `the changes to all ${total} files`}?`}
              yes="Yes, throw away"
              danger
              onNo={notNow}
              onYes={() => act('throw_away', onThrowAway)}
            >
              {set.workspace
                ? `In the workspace ${total === 1 ? 'it stays as it is' : 'they stay as they are'}, and so does your folder “${set.folder}”.`
                : `They cannot be brought back. Your folder “${set.folder}” stays as it is.`}
            </SecondTap>
          ) : (
            <>
              {set.blocked && good.length > 0 && <ChangesBlocked set={set} />}
              {next && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onOpenFile(next.path)}
                >
                  {answered === 0
                    ? total === 1
                      ? 'Look at the file'
                      : 'Start with the first file'
                    : `Go on: file ${ordered.indexOf(next) + 1} of ${total}`}
                </button>
              )}
              {good.length > 0 && (
                <button
                  type="button"
                  className={next ? 'btn-secondary' : 'btn-primary'}
                  disabled={set.blocked !== null || busy !== null}
                  onClick={() => setAsking('apply')}
                >
                  {busy === 'apply' ? `Applying ${files}…` : `Apply ${files} to “${set.folder}”`}
                </button>
              )}
              {good.length > 0 && waiting.length > 0 && (
                <p className="option-card-desc">{waitingWords(waiting.length)}</p>
              )}
              {good.length === 0 && waiting.length === 0 && (
                <p className="option-card-desc">You left everything out, so there is nothing to apply.</p>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

const waitingWords = (count: number) =>
  count === 1 ? '1 file waits until you have looked at it.' : `${count} files wait until you have looked at them.`;

function FileList({
  title,
  hint,
  files,
  open,
  online,
  onOpenFile,
}: {
  title: string;
  hint?: string;
  files: ChangedFile[];
  open: boolean;
  online: boolean;
  onOpenFile: (path: string) => void;
}) {
  return (
    <section className="change-list" aria-label={title}>
      <h3 className="work-part-title">{title}</h3>
      {hint && <p className="option-card-desc">{hint}</p>}
      <ul>
        {files.map((file) => (
          <li key={file.path}>
            <button type="button" className="change-list-row" disabled={!online} onClick={() => onOpenFile(file.path)}>
              {open && <OwnersSign file={file} />}
              <FileSummary file={file} applied={!open} />
              <ChevronIcon size={16} className="work-row-open" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function OwnersSign({ file }: { file: ChangedFile }) {
  if (file.leftOut) {
    return (
      <span className="change-owner left-out">
        <BlockedIcon size={18} />
        <span className="sr-only">Left out: </span>
      </span>
    );
  }
  if (isGood(file)) {
    return (
      <span className="change-owner good">
        <CheckIcon size={18} />
        <span className="sr-only">Good: </span>
      </span>
    );
  }
  return (
    <span className="change-owner">
      <span className="change-owner-empty" aria-hidden="true" />
      <span className="sr-only">Not looked at: </span>
    </span>
  );
}

function FileSummary({ file, applied }: { file: ChangedFile; applied: boolean }) {
  const name = shortName(file.path);
  const folder = file.path.slice(0, -name.length);
  const kind = describeKind(file, applied);
  const authors = authorsOf(file).length > 0 ? nameAuthors(file) : null;
  const signs = [
    ...(file.state === 'clash' ? [describeClash(file)] : []),
    ...(file.state === 'joined' ? ['Also changed on the Mac. Both versions are joined.'] : []),
    ...file.marks.map((mark) => MARK_WORDS[mark].short),
    ...file.findings
      .filter((finding) => finding.state !== 'solved')
      .map((finding) => {
        const { found, then } = describeFinding(finding, file);
        return `${found} ${then}`.trim();
      }),
  ];
  return (
    <span className="change-list-text">
      <span className="change-list-name">
        <bdi dir="ltr">{name}</bdi>
      </span>
      {folder && (
        <span className="change-list-folder">
          <bdi dir="ltr">{folder}</bdi>
        </span>
      )}
      <span className="change-list-facts">
        {file.leftOut && <strong>Left out</strong>}
        {kind && (
          <strong>
            <bdi dir="ltr">{kind}</bdi>
          </strong>
        )}
        {!file.movedWith && (
          <span className="change-amount">
            <span aria-hidden="true">
              +{file.added.toLocaleString('en')} −{file.removed.toLocaleString('en')}
            </span>
            <span className="sr-only">
              {file.added} added, {file.removed} taken out
            </span>
          </span>
        )}
        {authors && <span>{authors}</span>}
      </span>
      {signs.map((sign, i) => (
        <span key={i} className="change-list-sign">
          <WarningIcon size={14} />
          <span dir="auto">{sign}</span>
        </span>
      ))}
    </span>
  );
}

function Misfits({ misfits }: { misfits: Misfit[] }) {
  if (misfits.length === 0) return null;
  const agents = [...new Set(misfits.map((misfit) => misfit.agent))];
  return (
    <details className="changes-more">
      <summary>
        {formatCount(misfits.length, 'change')} by {agents.length === 1 ? agentName(agents[0]!) : 'the agents'} did
        not fit
      </summary>
      <p className="option-card-desc">These are not part of the changes. The files stayed as they were.</p>
      <ul>
        {misfits.map((misfit, i) => (
          <li key={i}>
            {agentName(misfit.agent)}: <bdi dir="ltr">{misfit.detail || 'a file'}</bdi>
          </li>
        ))}
      </ul>
    </details>
  );
}

function NotInCopy({ set }: { set: ChangeSet }) {
  const groups = groupNotCopied(set.notCopied);
  const count = groups.reduce((n, group) => n + group.count, 0);
  if (count === 0) return null;
  return (
    <details className="changes-more">
      <summary>
        {formatCount(count, 'file')} {count === 1 ? 'is' : 'are'} not in the copy
      </summary>
      <p className="option-card-desc">Agents did not get these files and cannot change them.</p>
      {groups.map(({ why, count: n, paths }) => (
        <div key={why}>
          <p>
            <strong>{REASON_WORDS[why]}</strong>
          </p>
          <ul>
            {paths.map((path) => (
              <li key={path}>
                <bdi dir="ltr">{path}</bdi>
              </li>
            ))}
            {n > paths.length && <li>{paths.length > 0 ? `and ${n - paths.length} more` : formatCount(n, 'file')}</li>}
          </ul>
        </div>
      ))}
    </details>
  );
}
