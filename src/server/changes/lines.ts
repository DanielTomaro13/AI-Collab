import crypto from 'node:crypto';
import type { DiffRow } from '../../shared/changes.js';
import type { CountLines, DiffText, DigestOf, RenewChange, RowsOf } from './types.js';

/*
 * Differences between two texts, line by line, without a package and without git. Lines keep their
 * line ends, so a line that differs only there counts as changed.
 */

/** `splitLines(text).join('')` is the text again. */
export const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Lines `aStart..aEnd` of the old text became lines `bStart..bEnd` of the new one. Ends are exclusive. */
export interface LineChange {
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

/** Beyond this many different lines the shortest result costs too much time and memory. */
const MAX_EDITS = 1500;
/** Unchanged lines that are shown around a change. */
const CONTEXT = 3;
/**
 * Where many lines each have a new version, this many old ones are shown and then their new ones.
 * Otherwise the owner would go through all of the old text before the first new line.
 */
const TOGETHER = 8;

/**
 * The shortest way from `a` to `b` (Myers 1986, greedy, with a stored trace), or null when it takes
 * more than `MAX_EDITS` lines.
 */
function shortestEdit(a: Int32Array, b: Int32Array): LineChange[] | null {
  const limit = Math.min(a.length + b.length, MAX_EDITS);
  // Entry `k + d` of round `d`: the furthest line of `a` on diagonal `k = x - y`.
  const trace: Int32Array[] = [];
  let last = new Int32Array(1);
  for (let d = 0; d <= limit; d += 1) {
    const next = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x = 0;
      if (d > 0) x = comesFromAbove(last, d, k) ? last[k + d]! : last[k + d - 2]! + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      next[k + d] = x;
      if (x >= a.length && y >= b.length) return walkBack(trace, d, a.length, b.length);
    }
    trace.push(next);
    last = next;
  }
  return null;
}

/** Whether diagonal `k` of round `d` is reached by adding a line (from `k + 1`) or by removing one. */
function comesFromAbove(previous: Int32Array, d: number, k: number): boolean {
  return k === -d || (k !== d && previous[k + d - 2]! < previous[k + d]!);
}

function walkBack(trace: readonly Int32Array[], rounds: number, endX: number, endY: number): LineChange[] {
  const changes: LineChange[] = [];
  let x = endX;
  let y = endY;
  for (let d = rounds; d > 0; d -= 1) {
    const previous = trace[d - 1]!;
    const k = x - y;
    const added = comesFromAbove(previous, d, k);
    const fromX = previous[added ? k + d : k + d - 2]!;
    const fromY = fromX - (added ? k + 1 : k - 1);
    const step = { aStart: fromX, aEnd: added ? fromX : fromX + 1, bStart: fromY, bEnd: added ? fromY + 1 : fromY };
    const next = changes.at(-1);
    if (next && next.aStart === step.aEnd && next.bStart === step.bEnd) {
      next.aStart = step.aStart;
      next.bStart = step.bStart;
    } else {
      changes.push(step);
    }
    x = fromX;
    y = fromY;
  }
  return changes.reverse();
}

/** Lines that are in both parts exactly once and in the same order: fixed points for large differences. */
function anchors(a: Int32Array, b: Int32Array): Array<[number, number]> {
  const seen = new Map<number, { a: number; b: number; countA: number; countB: number }>();
  a.forEach((line, i) => {
    const entry = seen.get(line);
    if (entry) entry.countA += 1;
    else seen.set(line, { a: i, b: -1, countA: 1, countB: 0 });
  });
  b.forEach((line, i) => {
    const entry = seen.get(line);
    if (!entry) return;
    entry.countB += 1;
    entry.b = i;
  });
  const pairs = [...seen.values()].filter((entry) => entry.countA === 1 && entry.countB === 1);
  // The longest run of pairs whose places in `b` go up as well.
  const tails: number[] = [];
  const previous = new Int32Array(pairs.length).fill(-1);
  pairs.forEach((pair, i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]!.b < pair.b) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[i] = tails[low - 1]!;
    tails[low] = i;
  });
  const result: Array<[number, number]> = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) result.push([pairs[i]!.a, pairs[i]!.b]);
  return result.reverse();
}

function compare(a: Int32Array, b: Int32Array, aAt: number, bAt: number, out: LineChange[]): void {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }
  if (start === aEnd && start === bEnd) return;
  const push = (change: LineChange): void => {
    const moved = {
      aStart: change.aStart + aAt + start,
      aEnd: change.aEnd + aAt + start,
      bStart: change.bStart + bAt + start,
      bEnd: change.bEnd + bAt + start,
    };
    const last = out.at(-1);
    if (last && last.aEnd === moved.aStart && last.bEnd === moved.bStart) {
      last.aEnd = moved.aEnd;
      last.bEnd = moved.bEnd;
    } else {
      out.push(moved);
    }
  };
  const middleA = a.subarray(start, aEnd);
  const middleB = b.subarray(start, bEnd);
  const everything = { aStart: 0, aEnd: middleA.length, bStart: 0, bEnd: middleB.length };
  if (middleA.length === 0 || middleB.length === 0) return push(everything);
  const edits = shortestEdit(middleA, middleB);
  if (edits) return edits.forEach(push);
  const fixed = anchors(middleA, middleB);
  if (fixed.length === 0) return push(everything);
  let fromA = 0;
  let fromB = 0;
  for (const [i, j] of [...fixed, [middleA.length, middleB.length] as const]) {
    compare(middleA.subarray(fromA, i), middleB.subarray(fromB, j), aAt + start + fromA, bAt + start + fromB, out);
    fromA = i + 1;
    fromB = j + 1;
  }
}

/** The changed places, in order. */
export function diffLines(a: readonly string[], b: readonly string[]): LineChange[] {
  const ids = new Map<string, number>();
  const idOf = (line: string): number => {
    let id = ids.get(line);
    if (id === undefined) ids.set(line, (id = ids.size));
    return id;
  };
  const out: LineChange[] = [];
  compare(Int32Array.from(a, idOf), Int32Array.from(b, idOf), 0, 0, out);
  return out;
}

/**
 * Joins two sets of changes to the same text, or null when both sides changed the same place.
 * Changes with at most `gap` lines between them often belong together, so they count as one place.
 */
export function mergeLines(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  gap = 1,
): string[] | null {
  const sides = [
    { lines: mine, changes: diffLines(base, mine), next: 0 },
    { lines: theirs, changes: diffLines(base, theirs), next: 0 },
  ];
  const joined: string[] = [];
  let at = 0;
  for (;;) {
    const start = Math.min(...sides.map((side) => side.changes[side.next]?.aStart ?? Infinity));
    if (start === Infinity) break;
    const first = sides.map((side) => side.next);
    let end = start;
    for (let grew = true; grew; ) {
      grew = false;
      for (const side of sides) {
        const change = side.changes[side.next];
        if (!change || change.aStart > end + gap) continue;
        end = Math.max(end, change.aEnd);
        side.next += 1;
        grew = true;
      }
    }
    // What each side made of the lines `start..end`, for the sides that changed them.
    const versions = sides.flatMap(({ lines, changes, next }, i) => {
      if (next === first[i]) return [];
      const [from, to] = [changes[first[i]!]!, changes[next - 1]!];
      return [lines.slice(from.bStart - (from.aStart - start), to.bEnd + (end - to.aEnd))];
    });
    const [one, other] = versions;
    if (other && (one!.length !== other.length || one!.some((line, i) => line !== other[i]))) return null;
    for (const line of base.slice(at, start)) joined.push(line);
    for (const line of one!) joined.push(line);
    at = end;
  }
  for (const line of base.slice(at)) joined.push(line);
  return addsTwice(base, sides[0]!.lines, sides[1]!.lines, joined) ? null : joined;
}

/**
 * Whether a line that both sides added, and that was not there before, would now be there more often
 * than on either side. Both did the same then, but the differences put it in two places.
 */
function addsTwice(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  joined: readonly string[],
): boolean {
  const old = new Set(base);
  const count = (lines: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const line of lines) {
      // Brackets and empty lines say nothing.
      if (!old.has(line) && /[\p{L}\p{N}]/u.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return counts;
  };
  const [inMine, inTheirs] = [count(mine), count(theirs)];
  return [...count(joined)].some(([line, times]) => {
    const [one, other] = [inMine.get(line) ?? 0, inTheirs.get(line) ?? 0];
    return one > 0 && other > 0 && times > Math.max(one, other);
  });
}

export const renewChange: RenewChange = ({ before, after }, real) => {
  if (real.found === 'refused') return { result: 'clash', why: real.why };
  const now = real.found === 'text' ? real.text : null;
  if (now === before) return { result: 'same' };
  if (now === after) return { result: 'done' };
  if (now === null) return { result: 'clash', why: 'gone' };
  if (before === null) return { result: 'clash', why: 'already_there' };
  if (after === null) return { result: 'clash', why: 'same_lines' };
  const lines = mergeLines(splitLines(before), splitLines(now), splitLines(after));
  if (!lines) return { result: 'clash', why: 'same_lines' };
  const both = lines.join('');
  return both === now ? { result: 'done' } : { result: 'joined', before: now, after: both };
};

// ---------------------------------------------------------------------------
// What is shown
// ---------------------------------------------------------------------------

/**
 * Characters that cannot be seen, that look like a normal space, or that turn a line around.
 * Tabs, line breaks and the normal space are not among them; a carriage return is when it stands alone.
 */
export const HIDDEN =
  /(?![\t\n ]|\r\n)[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\p{Variation_Selector}\u2800]/u;
const HIDDEN_ALL = new RegExp(HIDDEN, 'gu');

export const hasHidden = (text: string): boolean => HIDDEN.test(text);

const writtenOut = (char: string): string =>
  `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`;

/** With a mark such as `[U+202E]` in the place of each of these characters. */
export const showHidden = (text: string): string => text.replace(HIDDEN_ALL, writtenOut);

/** The lines of the new text that are not in the old one at the same place. */
export function newLines(before: string | null, after: string): string[] {
  const lines = splitLines(after);
  if (before === null) return lines;
  return diffLines(splitLines(before), lines).flatMap((change) => lines.slice(change.bStart, change.bEnd));
}

export const countLines: CountLines = (before, after) => {
  let added = 0;
  let removed = 0;
  for (const change of diffLines(splitLines(before ?? ''), splitLines(after ?? ''))) {
    added += change.bEnd - change.bStart;
    removed += change.aEnd - change.aStart;
  }
  return { added, removed };
};

const endOf = (line: string): string => /\r?\n$/.exec(line)?.[0] ?? '';
const bodyOf = (line: string): string => line.slice(0, line.length - endOf(line).length);

/** A line that differs from its old version only in its end says so. */
const END_NAMES: Record<string, string> = { '\r\n': ' [Windows line end]', '\n': '', '': ' [no line end]' };

interface Row {
  kind: DiffRow['kind'];
  line: number;
  /** Without its line end. */
  text: string;
  note: string;
  count?: number;
}

function changedRows(kind: 'removed' | 'added', at: number, lines: readonly string[], others: readonly string[]): Row[] {
  const ends = new Map(others.map((line) => [bodyOf(line), endOf(line)]));
  return lines.map((line, i) => {
    const [text, end] = [bodyOf(line), endOf(line)];
    const other = ends.get(text);
    return { kind, line: at + i + 1, text, note: other === undefined || other === end ? '' : END_NAMES[end]! };
  });
}

/** Every row there is: the changed places, a few lines around them, and how many are left out between. */
function allRows(before: string | null, after: string | null, together = Infinity): Row[] {
  const a = splitLines(before ?? '');
  const b = splitLines(after ?? '');
  const rows: Row[] = [];
  const show = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) rows.push({ kind: 'same', line: i + 1, text: bodyOf(b[i]!), note: '' });
  };
  /** Unchanged lines, of which the first `head` and the last `tail` are shown. */
  const unchanged = (from: number, to: number, head: number, tail: number): void => {
    const count = to - from - head - tail;
    // The note about a single line would take as much room as the line.
    if (count <= 1) return show(from, to);
    show(from, from + head);
    rows.push({ kind: 'skipped', line: from + head + 1, text: '', note: '', count });
    show(to - tail, to);
  };
  let at = 0;
  for (const change of diffLines(a, b)) {
    unchanged(at, change.bStart, rows.length === 0 ? 0 : CONTEXT, CONTEXT);
    const [old, fresh] = [a.slice(change.aStart, change.aEnd), b.slice(change.bStart, change.bEnd)];
    const removed = changedRows('removed', change.aStart, old, fresh);
    const added = changedRows('added', change.bStart, fresh, old);
    const step = removed.length === added.length && removed.length > 2 * together ? together : Infinity;
    for (let i = 0; i < Math.max(removed.length, added.length); i += step) {
      // One by one: a file can have more rows than a call can have arguments.
      for (const row of removed.slice(i, i + step)) rows.push(row);
      for (const row of added.slice(i, i + step)) rows.push(row);
    }
    at = change.bEnd;
  }
  if (rows.length > 0) unchanged(at, b.length, CONTEXT, 0);
  return rows;
}

export const rowsOf: RowsOf = (before, after, from, count) => {
  const rows = allRows(before, after, TOGETHER);
  return {
    rows: rows.slice(from, from + count).map(({ kind, line, text, note, count: skipped }) => {
      const written = showHidden(text);
      return {
        kind,
        line,
        text: written + note,
        ...(written === text ? {} : { hidden: true }),
        ...(skipped === undefined ? {} : { count: skipped }),
      };
    }),
    next: from + count < rows.length ? from + count : null,
  };
};

const SIGNS = { same: ' ', removed: '-', added: '+' } as const;

export const diffText: DiffText = (before, after) =>
  allRows(before, after)
    .map(({ kind, line, text, note, count }) =>
      kind === 'skipped' ? `(${count} unchanged lines)` : `${SIGNS[kind]} ${String(line).padStart(4)} ${text}${note}`,
    )
    .join('\n');

export const digestOf: DigestOf = (path, before, after) =>
  crypto.createHash('sha256').update(JSON.stringify([path, before, after])).digest('hex');
