import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChangedFile, ChangeSet, DiffRow } from '../../shared/changes.js';
import { agentName } from '../../shared/wording.js';
import {
  cutLine,
  describeClash,
  describeFinding,
  describeKind,
  describeLines,
  isGood,
  isLong,
  MARK_WORDS,
  nameAuthors,
  shortName,
  toBlocks,
  type RowBlock,
  type Span,
} from '../lib/changes.js';
import { joinNames } from '../lib/format.js';
import type { LoadRows } from '../lib/use-changes.js';
import { formatCount } from '../lib/work.js';
import { BlockedIcon, CheckIcon, WarningIcon } from './Icons.js';

/** A button that has just changed its meaning does nothing for a moment, so a second tap is not a yes. */
const TOO_SOON_MS = 600;

function useSettled(meaning: string): boolean {
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(meaning), TOO_SOON_MS);
    return () => window.clearTimeout(timer);
  }, [meaning]);
  return settled === meaning;
}

interface ChangeFileViewProps {
  set: ChangeSet;
  file: ChangedFile;
  /** Nothing can be decided any more, only read. */
  readOnly: boolean;
  /** Without the Mac nothing can be decided for now. */
  online: boolean;
  loadRows: LoadRows;
  onOutdated: () => void;
  onLook: (file: ChangedFile, keep: boolean) => void;
  onAskForChange: (file: ChangedFile) => void;
  /** Resolves to what went wrong, or null. */
  onAskAgain: (file: ChangedFile) => Promise<string | null>;
  /** In a set that is only read: to the file before and after this one. */
  onStep: { back: (() => void) | null; on: (() => void) | null };
}

/** One file: who changed it and why, what was, what is new, and the owner's answer. */
export function ChangeFileView({
  set,
  file,
  readOnly,
  online,
  loadRows,
  onOutdated,
  onLook,
  onAskForChange,
  onAskAgain,
  onStep,
}: ChangeFileViewProps) {
  const { path, digest } = file;
  const version = `${digest}\n${path}`;
  const headRef = useRef<HTMLHeadingElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [again, setAgain] = useState<{ busy: boolean; problem: string | null }>({ busy: false, problem: null });
  const { rows, next, loading, failed, loadMore } = useRows(set.id, file, loadRows, onOutdated);

  const [whole, setWhole] = useState<{ version: string; shown: ReadonlySet<DiffRow> }>({ version, shown: new Set() });
  const shownWhole = whole.version === version ? whole.shown : NONE;
  const cut = rows.filter((row) => isLong(row) && !shownWhole.has(row));
  const showWhole = (more: DiffRow[]) => setWhole({ version, shown: new Set([...shownWhole, ...more]) });

  useEffect(() => {
    bodyRef.current?.scrollTo(0, 0);
    headRef.current?.focus({ preventScroll: true });
  }, [version]);

  const started = rows.length > 0 || (!loading && !failed);
  const goesOn = next !== null || cut.length > 0;
  const settled = useSettled(`${version}\n${started}\n${goesOn}`);
  const clash = file.state === 'clash';

  return (
    <>
      <div className="sheet-body changes-body" ref={bodyRef}>
        <div className="change-file-head">
          <h3 ref={headRef} tabIndex={-1} className="change-file-name">
            <bdi dir="ltr">{path}</bdi>
          </h3>
          <p className="change-file-facts">
            {describeKind(file, readOnly) && (
              <strong>
                <bdi dir="ltr">{describeKind(file, readOnly)}</bdi>
              </strong>
            )}
            <span>{describeLines(file)}</span>
          </p>
          <OwnersAnswer file={file} set={set} />
        </div>

        {file.movedWith && !readOnly && (
          <p className="notice-box">
            <span>
              Moving takes two steps: <bdi dir="ltr">{file.kind === 'new' ? path : file.movedWith}</bdi> is
              added, and <bdi dir="ltr">{file.kind === 'new' ? file.movedWith : path}</bdi> is deleted. Say the
              same to both.
            </span>
          </p>
        )}
        {clash && <Sign strong>{describeClash(file)} This change cannot be applied.</Sign>}
        {file.state === 'joined' && (
          <Sign>
            {shortName(path)} was changed on the Mac meanwhile. Both versions are joined.
            {!file.seen && ' Look at it again.'}
          </Sign>
        )}
        {file.marks.map((mark) => (
          <Sign key={mark}>{MARK_WORDS[mark].long}</Sign>
        ))}
        {file.findings.map((finding, i) => {
          const { found, then } = describeFinding(finding, file);
          return finding.state === 'solved' ? (
            <p key={i} className="change-said">
              <CheckIcon size={16} />
              <span dir="auto">
                {found} {then}
              </span>
            </p>
          ) : (
            <Sign key={i}>
              {found} {then}
            </Sign>
          );
        })}
        {file.by
          .filter((by) => by.about.trim())
          .map((by, i) => (
            <p key={i} className="change-said" dir="auto">
              <span>
                <strong>{agentName(by.agent)}:</strong> “{by.about.trim()}”
              </span>
            </p>
          ))}
        {file.checkedBy.length > 0 && (
          <p className="change-said">
            <CheckIcon size={16} />
            <span>
              Checked by {joinNames(file.checkedBy.map((id) => agentName(id)), 'and')}, nothing found.
            </span>
          </p>
        )}

        <div className="change-rows" aria-busy={loading}>
          <Rows rows={rows} file={file} goesOn={next !== null} shownWhole={shownWhole} onShowWhole={(row) => showWhole([row])} />
          {loading && (
            <p className="work-empty" role="status">
              Loading the text…
            </p>
          )}
          {failed && (
            <div className="notice-box" role="alert">
              <span>The text of this file could not be loaded.</span>
              <button type="button" className="pill-btn" onClick={loadMore}>
                Try again
              </button>
            </div>
          )}
          {started && !loading && next !== null && (
            <p className="change-end">
              {rows.filter((row) => row.kind !== 'same' && row.kind !== 'skipped').length.toLocaleString('en')} of{' '}
              {(file.added + file.removed).toLocaleString('en')} changed lines shown
            </p>
          )}
          {started && !goesOn && <p className="change-end">End of the changes in this file</p>}
        </div>
      </div>

      <div className="changes-foot">
        {readOnly ? (
          <div className="change-answers">
            <button type="button" className="btn-secondary" disabled={!onStep.back} onClick={() => onStep.back?.()}>
              File before
            </button>
            {goesOn ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={loading || failed}
                onClick={() => (next !== null ? loadMore() : showWhole(cut))}
              >
                Show more
              </button>
            ) : null}
            <button type="button" className="btn-secondary" disabled={!onStep.on} onClick={() => onStep.on?.()}>
              Next file
            </button>
          </div>
        ) : !online ? (
          <p className="option-card-desc">{NO_MAC}</p>
        ) : (
          <>
            {!clash && set.files.every((other) => !other.seen) && (
              <p className="option-card-desc">
                Good means that you want the file like this. Nothing is written to your folder yet.
              </p>
            )}
            {again.problem && (
              <p className="changes-problem" role="alert">
                {again.problem}
              </p>
            )}
            <div className="change-answers">
              <button
                type="button"
                className="btn-secondary"
                disabled={!settled && !file.leftOut}
                aria-pressed={file.leftOut}
                onClick={() => onLook(file, false)}
              >
                Leave out
              </button>
              {!clash && (
                <button type="button" className="btn-secondary" onClick={() => onAskForChange(file)}>
                  Ask for a change
                </button>
              )}
              {clash && file.problem === 'same_lines' && (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={again.busy}
                  onClick={() => {
                    setAgain({ busy: true, problem: null });
                    void onAskAgain(file).then((problem) => setAgain({ busy: false, problem }));
                  }}
                >
                  Ask {nameAuthors({ by: file.by.slice(-1) }) || 'again'} to do it again
                </button>
              )}
              {!clash && (
                <button
                  type="button"
                  className="btn-primary change-good"
                  disabled={!settled || loading || failed || !started}
                  onClick={() => {
                    if (next !== null) loadMore();
                    else if (cut.length > 0) showWhole(cut);
                    else onLook(file, true);
                  }}
                >
                  {goesOn ? 'Show more' : 'Good ›'}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}

export const NO_MAC = 'Your Mac cannot be reached. You can go on when it can.';
const NONE: ReadonlySet<DiffRow> = new Set();

function OwnersAnswer({ file, set }: { file: ChangedFile; set: ChangeSet }) {
  if (set.status !== 'open') return null;
  if (file.leftOut) {
    return (
      <p className="change-answer">
        <BlockedIcon size={16} />
        You left this file out. It stays as it is in “{set.folder}”.
      </p>
    );
  }
  if (!isGood(file)) return null;
  return (
    <p className="change-answer good">
      <CheckIcon size={16} />
      You said Good to this file.
    </p>
  );
}

export function Sign({ children, strong }: { children: ReactNode; strong?: boolean }) {
  return (
    <p className={strong ? 'change-sign strong' : 'change-sign'}>
      <WarningIcon size={18} />
      <span dir="auto">{children}</span>
    </p>
  );
}

/** Loads a file page by page. What belongs to another file or version never shows up. */
function useRows(setId: string, file: ChangedFile, loadRows: LoadRows, onOutdated: () => void) {
  const { path, digest } = file;
  const [state, setState] = useState<{ rows: DiffRow[]; next: number | null; loading: boolean; failed: boolean }>({
    rows: [],
    next: 0,
    loading: true,
    failed: false,
  });
  const current = useRef('');
  current.current = `${setId}\n${digest}\n${path}`;
  const outdated = useRef(onOutdated);
  outdated.current = onOutdated;

  const load = useCallback(
    async (from: number, before: DiffRow[]) => {
      const wanted = `${setId}\n${digest}\n${path}`;
      setState({ rows: before, next: from, loading: true, failed: false });
      try {
        const page = await loadRows(setId, { path, digest }, from);
        if (current.current !== wanted) return;
        if (page.digest !== digest) {
          setState({ rows: [], next: 0, loading: false, failed: true });
          outdated.current();
          return;
        }
        setState({ rows: [...before, ...page.rows], next: page.next, loading: false, failed: false });
      } catch {
        if (current.current === wanted) setState({ rows: before, next: from, loading: false, failed: true });
      }
    },
    [setId, path, digest, loadRows],
  );

  useEffect(() => {
    // Leaving the file before this one took its mark away, and a text that is known arrives at once.
    current.current = `${setId}\n${digest}\n${path}`;
    void load(0, []);
    return () => {
      current.current = '';
    };
  }, [load, setId, digest, path]);

  return { ...state, loadMore: () => void load(state.next ?? 0, state.rows) };
}

// ---------------------------------------------------------------------------
// What was and what is new
// ---------------------------------------------------------------------------

const SIGNS: Record<RowBlock['kind'], string> = { same: '', removed: '−', added: '+', skipped: '' };

/** Both words where a text is replaced, and one where something only comes or goes. */
function titleOf(blocks: RowBlock[], at: number, file: ChangedFile, goesOn: boolean): string | null {
  const { kind } = blocks[at]!;
  if (kind === 'removed') {
    if (file.kind === 'deleted') return 'All of this is deleted';
    // At the end of a page the new text is most likely on the next one.
    const next = blocks[at + 1] ?? (goesOn ? { kind: 'added' } : null);
    return next?.kind === 'added' ? 'Before' : 'Taken out';
  }
  if (kind === 'added') {
    if (file.kind === 'new') return 'All of this is new';
    return blocks[at - 1]?.kind === 'removed' ? 'After' : 'Added';
  }
  return null;
}

function Rows({
  rows,
  file,
  goesOn,
  shownWhole,
  onShowWhole,
}: {
  rows: DiffRow[];
  file: ChangedFile;
  /** There are more pages. */
  goesOn: boolean;
  shownWhole: ReadonlySet<DiffRow>;
  onShowWhole: (row: DiffRow) => void;
}) {
  const blocks = useMemo(() => toBlocks(rows), [rows]);
  return blocks.map((block, i) => {
    if (block.kind === 'skipped') {
      const count = block.rows[0]!.count ?? 0;
      return (
        <p key={i} className="change-skipped">
          {count > 0 ? `${formatCount(count, 'line')} without changes` : 'Lines without changes'}
        </p>
      );
    }
    const title = titleOf(blocks, i, file, goesOn);
    return (
      <div key={i} className={`change-block ${block.kind}`}>
        {title ? <p className="change-block-title">{title}</p> : <span className="sr-only">Not changed</span>}
        {block.rows.map((row, n) => (
          <div key={n} className="change-row">
            <span className="change-line" aria-hidden="true">
              {row.line}
            </span>
            <span className="change-mark" aria-hidden="true">
              {SIGNS[row.kind]}
            </span>
            <LineText
              row={row}
              part={block.parts?.[n] ?? null}
              whole={!isLong(row) || shownWhole.has(row)}
              onShowWhole={() => onShowWhole(row)}
            />
          </div>
        ))}
      </div>
    );
  });
}

function LineText({
  row,
  part,
  whole,
  onShowWhole,
}: {
  row: DiffRow;
  part: Span | null;
  whole: boolean;
  onShowWhole: () => void;
}) {
  const text = whole ? row.text : cutLine(row.text);
  const [from, to] = part ?? [0, 0];
  return (
    <span className="change-text" dir="auto">
      {part && to > from ? (
        <>
          <Written text={text.slice(0, from)} hidden={row.hidden} />
          <strong className="change-part">
            <Written text={text.slice(from, to)} hidden={row.hidden} />
          </strong>
          <Written text={text.slice(to)} hidden={row.hidden} />
        </>
      ) : (
        <Written text={text} hidden={row.hidden} />
      )}
      {text === '' && <span className="sr-only">Empty line</span>}
      {!whole && (
        <button type="button" className="pill-btn change-whole" dir="ltr" onClick={onShowWhole}>
          Show the rest of this line ({(row.text.length - text.length).toLocaleString('en')} characters)
        </button>
      )}
    </span>
  );
}

/** Characters that nobody can see arrive written out. They are marked, so nobody takes them for text. */
function Written({ text, hidden }: { text: string; hidden?: boolean }) {
  if (!hidden) return text;
  return text.split(/(\[U\+[0-9A-F]{4,6}\])/).map((piece, i) =>
    i % 2 === 1 ? (
      <b key={i} className="change-hidden">
        {piece}
      </b>
    ) : (
      piece
    ),
  );
}
