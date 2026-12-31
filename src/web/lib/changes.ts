import { inOrder as agentsInOrder, type MessageRecord, type ProviderId } from '../../shared/types.js';
import { isLockFile } from '../../shared/changes.js';
import type {
  ChangedFile,
  ChangeFinding,
  ChangeMark,
  ChangeSet,
  DiffRow,
  FileProblem,
  FileReason,
  NotCopied,
} from '../../shared/changes.js';
import { agentName } from '../../shared/wording.js';
import { ApiClientError } from './api.js';
import { joinNames } from './format.js';
import { formatCount } from './work.js';

// ---------------------------------------------------------------------------
// Which file is next
// ---------------------------------------------------------------------------

/** The owner looked at this version and keeps it, so it can be written to the folder. */
export const isGood = (file: ChangedFile) => file.seen && !file.leftOut && file.state !== 'clash';

/** Waits for the owner: to be looked at, or to be left out because it cannot be written. */
export const isWaiting = (file: ChangedFile) => !file.leftOut && !isGood(file);

const unsolved = (file: ChangedFile) => file.findings.filter((f) => f.state !== 'solved');

/** Does not depend on what the owner did, so a file keeps its place and its number. */
export const needsCloseLook = (file: ChangedFile) =>
  file.state !== 'ok' || file.marks.length > 0 || unsolved(file).length > 0;

export interface FileGroups {
  close: ChangedFile[];
  others: ChangedFile[];
  /** Long files that a tool has written. Each of them still waits until it was opened. */
  byTools: ChangedFile[];
}

/** Tools only run in a workspace, so a copy has no files that they have written. */
export function inGroups(files: readonly ChangedFile[], isFromWorkspace: boolean): FileGroups {
  const isByTools = (file: ChangedFile) => isFromWorkspace && isLockFile(file.path);
  const rest = files.filter((file) => !needsCloseLook(file));
  return { close: files.filter(needsCloseLook), others: rest.filter((file) => !isByTools(file)), byTools: rest.filter(isByTools) };
}

/** The files in the order in which the owner goes through them. */
export function inOrder(files: readonly ChangedFile[], isFromWorkspace = false): ChangedFile[] {
  const { close, others, byTools } = inGroups(files, isFromWorkspace);
  return [...close, ...others, ...byTools];
}

/** The next file that waits, after `path` and then from the start. Null when there is none left. */
export function nextWaiting(ordered: readonly ChangedFile[], path: string | null): ChangedFile | null {
  const at = ordered.findIndex((file) => file.path === path);
  const others = [...ordered.slice(at + 1), ...ordered.slice(0, Math.max(at, 0))];
  return others.find(isWaiting) ?? null;
}

/** The set as it will be once the Mac has saved what was tapped a moment ago. */
export function withLooks(set: ChangeSet, looks: ReadonlyMap<string, Look>): ChangeSet {
  if (looks.size === 0) return set;
  return {
    ...set,
    files: set.files.map((file) => {
      const look = looks.get(lookKey(set.id, file));
      return look ? { ...file, seen: true, leftOut: !look.keep } : file;
    }),
  };
}

export interface Look {
  keep: boolean;
}
export const lookKey = (setId: string, file: Pick<ChangedFile, 'path' | 'digest'>) =>
  `${setId}\n${file.digest}\n${file.path}`;

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** Each is a sentence that can stand after the name of the file. */
export const REASON_WORDS: Record<FileReason, string> = {
  secret_name: 'Files with this name often hold passwords or keys.',
  secret_text: 'There is a password or key in it.',
  tool_folder: 'A tool fills this folder by itself.',
  agent_settings: 'It sets up the programs of the agents.',
  link: 'It is only a link to another place.',
  not_a_file: 'It is not a normal file.',
  too_big: 'It is too big.',
  not_text: 'It is not a text file. Pictures are an example.',
  bad_name: 'Its name has characters that cannot be shown.',
  same_name: 'Another file has nearly the same name.',
  unreadable: 'The Mac could not open it.',
  being_saved: 'It was just being saved.',
  outside: 'It is outside of the folder.',
  protected: 'Its name starts with a dot. Agents may not change such files.',
  names_copy: 'It names the place of the copy, which is gone after the answer.',
  no_such_file: 'There is no such file.',
  already_there: 'There is a file with this name already.',
  old_text_missing: 'The text to be replaced is not in it.',
  old_text_twice: 'The text to be replaced is in it more than once.',
  not_closed: 'The change was not finished.',
  other_change: 'Another agent changed it at the same time.',
  too_many: 'There were too many changes at once.',
  same_lines: 'The same lines were changed on the Mac.',
  gone: 'It was deleted or moved on the Mac.',
  changed_since: 'It was changed after that.',
  not_seen: 'You have not looked at the newest version.',
};

export const MARK_WORDS: Record<ChangeMark, { short: string; long: string }> = {
  starts_programs: {
    short: 'Can start programs.',
    long: 'Can start programs on your Mac. Look closely, or ask another AI about it first.',
  },
  steers_agents: {
    short: 'Tells AIs how to work.',
    long: 'Tells AIs how to work in this folder. They follow it from then on.',
  },
  hidden_characters: {
    short: 'Has hidden characters.',
    long: 'Has characters that nobody can see. They are written out here, such as [U+202E].',
  },
  new_address: {
    short: 'Loads from a new address.',
    long: 'Loads from a new address.',
  },
};

export const shortName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const nameOf = (agent: ProviderId) => agentName(agent);
export const authorsOf = (file: Pick<ChangedFile, 'by'>): ProviderId[] =>
  agentsInOrder(file.by.map((by) => by.agent));
export const nameAuthors = (file: Pick<ChangedFile, 'by'>) => joinNames(authorsOf(file).map(nameOf), 'and');

/** What a reviewer found, and what became of it. */
export function describeFinding(
  finding: ChangeFinding,
  file: Pick<ChangedFile, 'by' | 'checkedBy' | 'findings'>,
): { found: string; then: string } {
  const found = `${nameOf(finding.agent)} found: ${finding.problem}`;
  if (finding.state === 'open') return { found, then: '' };
  if (finding.state === 'solved') {
    return { found, then: finding.solvedBy ? `Solved, says ${nameOf(finding.solvedBy)}.` : 'Solved.' };
  }
  const authors = authorsOf(file);
  const change =
    authors.length === 1 ? `${nameOf(authors[0]!)} changed the file after that.` : 'The file was changed after that.';
  // Whoever found something in the newest version has looked at it as well.
  const isChecked = file.checkedBy.length > 0 || file.findings.some(({ state }) => state === 'open');
  return { found, then: `${change} ${isChecked ? 'Nobody has said that it is solved.' : 'Nobody has checked it again.'}` };
}

/** Why a file cannot be written, for the owner who looks at it. */
export function describeClash(file: Pick<ChangedFile, 'path' | 'problem' | 'by'>): string {
  const name = shortName(file.path);
  if (file.problem === 'same_lines') {
    return `Somebody at the Mac and ${nameAuthors(file) || 'an agent'} changed the same lines of ${name}.`;
  }
  return `${name} cannot be changed any more. ${file.problem ? REASON_WORDS[file.problem] : ''}`.trim();
}

/** What happens to the file, where the name alone does not say it. */
export function describeKind(file: ChangedFile, applied = false): string | null {
  if (file.leftOut && file.kind === 'deleted') return 'Stays as it is';
  if (file.movedWith) {
    if (file.kind !== 'deleted') return `Moved here from ${file.movedWith}`;
    return `${applied ? 'Moved' : 'Moves'} to ${file.movedWith}`;
  }
  if (file.kind === 'new') return 'New file';
  if (file.kind !== 'deleted') return null;
  return applied ? 'Deleted' : 'Will be deleted';
}

export function describeLines({ added, removed }: { added: number; removed: number }): string {
  const parts = [
    ...(added > 0 ? [`${formatCount(added, 'line')} added`] : []),
    ...(removed > 0 ? [`${formatCount(removed, 'line')} taken out`] : []),
  ];
  return parts.join(', ') || 'no lines changed';
}

export const countLines = (files: readonly ChangedFile[]) => ({
  added: files.reduce((n, f) => n + f.added, 0),
  removed: files.reduce((n, f) => n + f.removed, 0),
});

/** How many files each agent worked on. Two agents in one file both count, and one file counts once. */
export function filesPerAgent(files: readonly ChangedFile[]): Array<{ agent: ProviderId; files: number }> {
  return agentsInOrder(files.flatMap((file) => file.by.map((by) => by.agent))).map((agent) => ({
    agent,
    files: new Set(files.filter((file) => file.by.some((by) => by.agent === agent)).map((file) => file.path)).size,
  }))
    .filter((entry) => entry.files > 0)
    .sort((a, b) => b.files - a.files);
}

/** Why nothing can be written or put back right now. */
export function describeBlocked(set: Pick<ChangeSet, 'blocked' | 'folder' | 'status'>): string | null {
  switch (set.blocked) {
    case 'working':
      return set.status === 'open'
        ? 'Agents are still working. You can look already, and apply when they are done.'
        : 'Agents are still working. Undo is possible when they are done.';
    case 'writing':
      return `Files are being written to “${set.folder}” right now.`;
    case 'folder_closed':
      return `“${set.folder}” is closed for changes. Allow it on the Mac:`;
    case 'folder_missing':
      return `“${set.folder}” was not found on the Mac. It may have been moved, or its disk is not connected.`;
    default:
      return null;
  }
}

/** The reasons why files are not in the copy, the most frequent first, with the files that are known. */
export function groupNotCopied({ files, counts }: NotCopied): Array<{ why: FileReason; count: number; paths: string[] }> {
  return (Object.entries(counts) as Array<[FileReason, number]>)
    .map(([why, count]) => ({ why, count, paths: files.filter((f) => f.why === why).map((f) => f.path) }))
    .filter((group) => group.count > 0)
    .sort((a, b) => b.count - a.count);
}

export interface Misfit {
  agent: ProviderId;
  /** Which file, if the agent said it. */
  detail: string;
}

/** Changes of the agents in one run that did not fit. */
export function listMisfits(messages: readonly MessageRecord[], runId: string): Misfit[] {
  return messages.flatMap((message) => {
    const { agentId } = message;
    if (message.runId !== runId || !agentId) return [];
    return (message.activity ?? [])
      .filter((a) => a.kind === 'change_file' && a.outcome === 'failed')
      .map((a) => ({ agent: agentId, detail: a.detail?.trim() ?? '' }));
  });
}

const NOTHING_DONE = { apply: 'Nothing was written.', undo: 'Nothing was put back.' };
const listFiles = (files: readonly FileProblem[]) => {
  const names = files.map((file) => shortName(file.path));
  return names.length <= 2 ? joinNames(names, 'and') : `${names[0]} and ${names.length - 1} more files`;
};

/** What went wrong with a tap on a set of changes, in words that help. */
export function describeChangeError(err: unknown, what: 'apply' | 'undo' | 'look' | 'other'): string {
  const nothing = what === 'apply' || what === 'undo' ? NOTHING_DONE[what] : '';
  if (!(err instanceof ApiClientError)) return `That did not work. ${nothing || 'Try again.'}`.trim();
  if (err.status === 0) {
    return nothing
      ? 'Your Mac did not answer, so it is not known whether this worked. It shows here once your Mac can be reached.'
      : err.message;
  }
  if (err.code === 'RUN_CONFLICT') return `Agents are still working. ${nothing || 'Try again when they are done.'}`;
  if (err.status === 404) return 'These changes are not there any more.';
  // The Mac had trouble itself, so what became of the files is not promised. The card shows it.
  if (err.status >= 500) return err.message;
  const files = err.files ?? [];
  if (files.length === 0) return `${err.message} ${nothing}`.trim();
  const were = files.length === 1 ? 'was' : 'were';
  const changed = files.filter((file) => file.why === 'changed_since');
  if (what === 'undo' && changed.length === files.length) {
    return `${listFiles(files)} ${were} changed after that. ${nothing}`;
  }
  if (what === 'look') return `${listFiles(files)} has just changed. Look at it again.`;
  if (changed.length === files.length) {
    return `${listFiles(files)} ${were} changed on the Mac meanwhile. ${nothing} Look again.`;
  }
  const other = files.find((file) => file.why !== 'changed_since')!;
  return `${shortName(other.path)}: ${REASON_WORDS[other.why]} ${nothing}`.trim();
}

/** What goes into the message box to have a change made again on the file as it is now. */
export function askAgainText(file: ChangedFile): string {
  const agent = file.by.at(-1)?.agent;
  const to = agent ? `@${nameOf(agent)} ` : '';
  return `${to}${file.path} was changed on the Mac meanwhile. Please look at it as it is now and make your change again.`;
}

// ---------------------------------------------------------------------------
// Rows of one file
// ---------------------------------------------------------------------------

/** Lines that follow each other and are all old, all new or all unchanged. */
export interface RowBlock {
  kind: DiffRow['kind'];
  rows: DiffRow[];
  /** For each row the part that differs from its other version, if the two can be compared. */
  parts?: Array<Span | null>;
}

export function toBlocks(rows: readonly DiffRow[]): RowBlock[] {
  const blocks: RowBlock[] = [];
  for (const row of rows) {
    const last = blocks.at(-1);
    if (last && last.kind === row.kind && row.kind !== 'skipped') last.rows.push(row);
    else blocks.push({ kind: row.kind, rows: [row] });
  }
  blocks.forEach((block, i) => {
    const next = blocks[i + 1];
    // Line by line this only makes sense when each old line has one new line.
    if (block.kind !== 'removed' || next?.kind !== 'added' || block.rows.length !== next.rows.length) return;
    const pairs = block.rows.map((row, n) => differentPart(row.text, next.rows[n]!.text));
    block.parts = pairs.map((pair) => pair?.before ?? null);
    next.parts = pairs.map((pair) => pair?.after ?? null);
  });
  return blocks;
}

/** From here up to there, without the end. */
export type Span = [number, number];

/** Letters and digits of any script belong together, and so does a character that is written out. */
const WORDS = /\[U\+[0-9A-F]{4,6}\]|[\p{L}\p{N}\p{M}_]+|\s+|[^]/gu;
const LONGEST_COMPARED = 5_000;

/**
 * Where two versions of a line differ, from the first to the last word that is not the same. Null
 * when they have too little in common for that to help.
 */
export function differentPart(before: string, after: string): { before: Span; after: Span } | null {
  if (before === after || before.length > LONGEST_COMPARED || after.length > LONGEST_COMPARED) return null;
  const a = before.match(WORDS) ?? [];
  const b = after.match(WORDS) ?? [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end += 1;
  const length = (words: readonly string[]) => words.reduce((n, word) => n + word.length, 0);
  const head = length(a.slice(0, start));
  const tail = length(a.slice(a.length - end));
  const same = (before.slice(0, head) + before.slice(before.length - tail)).trim().length;
  if (same * 3 < Math.max(before.trim().length, after.trim().length)) return null;
  return { before: [head, before.length - tail], after: [head, after.length - tail] };
}

/** Longer lines are shown in part first. A file on one line can be as long as a book. */
export const LONG_LINE = 2_000;
export const isLong = (row: DiffRow) => row.text.length > LONG_LINE;

/** How far to show a long line, without cutting a character in two. */
export function cutLine(text: string): string {
  const last = text.charCodeAt(LONG_LINE - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? LONG_LINE - 1 : LONG_LINE);
}

// ---------------------------------------------------------------------------
// Saved on this device
// ---------------------------------------------------------------------------

/** What a saved conversation keeps of a set: enough for its card, and nothing from inside the files. */
export const forDevice = (set: ChangeSet): ChangeSet => ({
  ...set,
  notCopied: { files: [], counts: {} },
  files: set.files.map((file) => ({ ...file, findings: [], by: file.by.map((by) => ({ ...by, about: '' })) })),
});
