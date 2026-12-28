import type { FileReason } from '../../shared/changes.js';
import type { Block, Placed, PlaceBlocks, PlaceOptions } from './types.js';

const BYTE_ORDER_MARK = '\uFEFF';

/** One file on its way through the blocks of an answer. */
interface Draft {
  path: string;
  before: string | null;
  after: string | null;
  about: string[];
  last: Block;
  failed: boolean;
  /** The path itself is refused, so no block can fit. */
  refused: boolean;
}

type Result = { after: string | null } | { why: FileReason };

export const placeBlocks: PlaceBlocks = (blocks, o) => {
  const drafts = new Map<string, Draft>();
  const failed: Placed['failed'] = [];
  const fail = (draft: Draft, why: FileReason): void => {
    draft.failed = true;
    failed.push({ path: draft.path, why, block: draft.last });
  };

  for (const block of blocks) {
    const found = o.read(block.path);
    const path = found?.path ?? block.path;
    const known = drafts.get(path);
    const before = found?.text ?? null;
    const draft = known ?? { path, before, after: before, about: [], last: block, failed: false, refused: false };
    draft.last = block;
    if (block.about && !draft.about.includes(block.about)) draft.about.push(block.about);
    if (!known) {
      const problem = o.problemOf(path, null) ?? (block.kind === 'new' && before === null ? clash(path, drafts, o) : null);
      drafts.set(path, draft);
      if (problem) {
        draft.refused = true;
        fail(draft, problem);
      }
    }
    if (draft.refused) continue;
    const result = applyBlock(block, draft, o);
    if ('why' in result) fail(draft, result.why);
    else draft.after = result.after;
  }

  const files = [...drafts.values()].filter((draft) => {
    if (draft.failed || draft.after === draft.before) return false;
    const problem = draft.after === null ? null : o.problemOf(draft.path, draft.after);
    if (problem) fail(draft, problem);
    return !problem;
  });
  return {
    files: files.map(({ path, before, after, about }) => ({ path, before, after, about: about.join(' ') })),
    failed,
  };
};

function applyBlock(block: Block, { path, before, after }: Draft, o: PlaceOptions): Result {
  if (block.kind === 'new') {
    if (after !== null) return { why: 'already_there' };
    return { after: before === null ? block.text : inFormOf(before, block.text) };
  }
  if (after === null) return { why: 'no_such_file' };
  if (block.kind === 'delete') return o.changedSince(path) ? { why: 'other_change' } : { after: null };
  return replaceLines(after, block.old, block.text);
}

/** Two new files that a Mac would take for one, or a file where a folder has to be. */
function clash(path: string, drafts: ReadonlyMap<string, Draft>, o: PlaceOptions): FileReason | null {
  const parts = path.split('/');
  for (let end = 1; end < parts.length; end += 1) {
    const above = parts.slice(0, end).join('/');
    if (drafts.has(above) || o.read(above)) return 'not_a_file';
  }
  const alike = (name: string): string => name.normalize('NFKC').toLowerCase();
  for (const { path: other, before } of drafts.values()) {
    if (other.startsWith(`${path}/`)) return 'not_a_file';
    if (before === null && alike(other) === alike(path)) return 'same_name';
  }
  return null;
}

/** Lines with their ends, so that together they are the text again. */
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const endOf = (line = ''): string => /\r?\n$/.exec(line)?.[0] ?? '';
const bare = (line: string): string => line.slice(0, line.length - endOf(line).length);
const withoutMark = (text: string): string => (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text);

/**
 * Replaces lines that are in the file exactly once. Only their line ends may differ, because models
 * cannot see those: new lines get the kind that is used there, and lines that stay keep their own.
 */
function replaceLines(text: string, oldText: string, newText: string): Result {
  const mark = text.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  const lines = splitLines(withoutMark(text));
  // An empty file has no lines that could be named.
  if (lines.length === 0 && oldText.trim() === '') return { after: mark + newText };
  const oldLines = splitLines(withoutMark(oldText)).map(bare);
  const newLines = splitLines(withoutMark(newText)).map(bare);
  if (oldLines.length === 0) return { why: 'old_text_missing' };

  const all = `\n${lines.map(bare).join('\n')}\n`;
  const wanted = `\n${oldLines.join('\n')}\n`;
  const found = all.indexOf(wanted);
  if (found < 0) return { why: 'old_text_missing' };
  if (all.includes(wanted, found + 1)) return { why: 'old_text_twice' };

  const least = Math.min(oldLines.length, newLines.length);
  let top = 0;
  while (top < least && oldLines[top] === newLines[top]) top += 1;
  let bottom = 0;
  while (bottom < least - top && oldLines.at(-1 - bottom) === newLines.at(-1 - bottom)) bottom += 1;

  const start = all.slice(0, found).split('\n').length - 1;
  const from = start + top;
  const to = start + oldLines.length - bottom;
  const kept = lines.slice(0, from);
  const added = newLines.slice(top, newLines.length - bottom);
  const usual = [lines[from], lines[from - 1], lines[0]].map(endOf).find(Boolean) ?? '\n';
  let middle = added.map((line) => line + usual).join('');
  // The file does not end with a line break, and what is added is its new end.
  if (added.length > 0 && to === lines.length && endOf(lines.at(-1)) === '') {
    middle = middle.slice(0, -usual.length);
    if (from === lines.length) kept.push(usual);
  }
  return { after: mark + kept.join('') + middle + lines.slice(to).join('') };
}

/** A file that is written completely new keeps the kind of line ends and the mark at the start of the old one. */
function inFormOf(old: string, text: string): string {
  const ends = splitLines(old).map(endOf).filter(Boolean);
  const crlf = ends.length > 0 && ends.every((end) => end === '\r\n');
  const mark = old.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '';
  return mark + (crlf ? withoutMark(text).replaceAll('\n', '\r\n') : withoutMark(text));
}
