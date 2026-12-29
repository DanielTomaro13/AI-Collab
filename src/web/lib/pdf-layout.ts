/**
 * Turns the loose pieces of text of a page into lines that read like the page: paragraphs, columns
 * one after the other, and tables row by row.
 */

/** A piece of text on a page. `x` runs in the direction of reading and `y` down to its baseline. */
export interface Piece {
  text: string;
  x: number;
  y: number;
  width: number;
  /** Height of the letters. The distances below are all shares of it. */
  size: number;
  rtl: boolean;
  /** Where it comes in the file, and whether there is a space between it and the piece before. */
  order: number;
  spaceBefore: boolean;
}

/** Pieces that stand close together on one line. */
interface Run {
  pieces: Piece[];
  x0: number;
  x1: number;
  y: number;
  size: number;
}

interface Line {
  /** Where its highest and its lowest part stands. */
  top: number;
  y: number;
  size: number;
  runs: Run[];
}

const WORD_GAP = 0.12;
/** From here on a gap may be one between two columns. */
const RUN_GAP = 0.75;
/** A gap that is too wide for a line of text, also when no other line has it. */
const WIDE_GAP = 2.5;
const SAME_LINE = 0.3;
/** The most from one line of a cell to the next. */
const WRAPPED = 1.35;
const RAISED = 0.6;
const MIN_COLUMN_LINES = 4;
const MIN_COLUMN_WORDS = 3.5;
const MAX_GUTTERS = 12;
/** Shorter lines, such as those of an address, are not a paragraph that goes on. */
const MIN_PARAGRAPH_WIDTH = 14;

const CELL = ' | ';
const LIST_ITEM = /^(?:[•●○◦▪■□–—\-*‣·]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,4})[.)])\s/;
const LIST_MARK = /^(?:[•●○◦▪■□–—\-*‣·]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,4})[.)])$/;
const HYPHENATED = /(\p{L}{2,})[-\u2010]$/u;
/** The last word of a line. No word is longer, and in a much longer text the search would take minutes. */
const lastWord = (text: string): string => text.slice(-200);
const RAISED_NUMBER = /^[+\-−]?\d[\d,]*$/;
const CJK = /[\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/;

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const end = (piece: Piece): number => piece.x + piece.width;
const byX = (a: { x: number }, b: { x: number }): number => a.x - b.x;

/** Groups by baseline. A small raised or lowered mark joins the line whose text it touches. */
function groupLines(pieces: readonly Piece[]): Piece[][] {
  const groups: { y: number; size: number; pieces: Piece[] }[] = [];
  for (const piece of [...pieces].sort((a, b) => a.y - b.y)) {
    const last = groups.at(-1);
    if (last && piece.y - last.y <= SAME_LINE * Math.max(piece.size, last.size)) {
      last.pieces.push(piece);
      last.size = Math.max(last.size, piece.size);
    } else {
      groups.push({ y: piece.y, size: piece.size, pieces: [piece] });
    }
  }
  for (const [i, group] of groups.entries()) {
    for (const other of [groups[i + 1], groups[i - 1]]) {
      if (!other || group.size > 0.8 * other.size) continue;
      if (Math.abs(other.y - group.y) > RAISED * other.size) continue;
      const main = other.pieces.filter((piece) => piece.size === other.size);
      const isMark = (piece: Piece) =>
        main.some((m) => Math.min(Math.abs(piece.x - end(m)), Math.abs(m.x - end(piece))) < 0.35 * m.size) &&
        main.every((m) => piece.x + piece.width / 2 < m.x || piece.x + piece.width / 2 > end(m));
      other.pieces.push(...group.pieces.filter(isMark));
      group.pieces = group.pieces.filter((piece) => !isMark(piece));
    }
  }
  return groups.map((group) => group.pieces).filter((line) => line.length > 0);
}

function toRuns(pieces: readonly Piece[]): Run[] {
  return groupLines(pieces).flatMap((line) => {
    const main = line.reduce((a, b) => (b.size > a.size || (b.size === a.size && b.width > a.width) ? b : a));
    const runs: Run[] = [];
    for (const piece of [...line].sort(byX)) {
      const last = runs.at(-1);
      const isListMark = last?.pieces.length === 1 && LIST_MARK.test(last.pieces[0]!.text.trim());
      if (last && piece.x - last.x1 <= (isListMark ? 4 : RUN_GAP) * main.size) {
        last.pieces.push(piece);
        last.x1 = Math.max(last.x1, end(piece));
        last.size = Math.max(last.size, piece.size);
      } else {
        runs.push({ pieces: [piece], x0: piece.x, x1: end(piece), y: main.y, size: piece.size });
      }
    }
    return runs;
  });
}

const overlap = (a: Run, b: Run): boolean => a.x0 < b.x1 && b.x0 < a.x1;

/** What stands side by side is one line, also when it is a little higher or lower than the rest. */
function toLines(runs: readonly Run[]): Line[] {
  const lines: Line[] = [];
  for (const run of [...runs].sort((a, b) => a.y - b.y)) {
    const line = lines.at(-1);
    const beside = line?.runs.filter((other) => run.y - other.y < RUN_GAP * run.size) ?? [];
    if (line && beside.length > 0 && !beside.some((other) => overlap(run, other))) {
      line.runs.push(run);
      line.y = run.y;
      line.size = Math.max(line.size, run.size);
    } else {
      lines.push({ top: run.y, y: run.y, size: run.size, runs: [run] });
    }
  }
  for (const line of lines) line.runs.sort((a, b) => a.x0 - b.x0 || a.y - b.y);
  return lines;
}

/** Pieces that run against the direction of the line, such as a number in Arabic text, keep their order. */
function inReadingOrder(pieces: readonly Piece[], rtl: boolean): Piece[] {
  const ordered: Piece[] = [];
  let turned: Piece[] = [];
  for (const piece of [...pieces].sort(byX)) {
    if (piece.rtl !== rtl) {
      turned.unshift(piece);
      continue;
    }
    ordered.push(...turned, piece);
    turned = [];
  }
  return [...ordered, ...turned];
}

function joinPieces(pieces: readonly Piece[], rtl: boolean): string {
  const size = Math.max(...pieces.map((piece) => piece.size));
  const baseline = pieces.reduce((a, b) => (b.size > a.size || (b.size === a.size && b.width > a.width) ? b : a)).y;
  let text = '';
  let last: Piece | undefined;
  for (const piece of inReadingOrder(pieces, rtl)) {
    const raised = piece.size < 0.8 * size && baseline - piece.y > 0.15 * size && RAISED_NUMBER.test(piece.text);
    if (last) {
      const gap = Math.max(piece.x - end(last), last.x - end(piece));
      const isNext = Math.abs(piece.order - last.order) === 1;
      const later = piece.order > last.order ? piece : last;
      const hasSpace = gap > WORD_GAP * size || (isNext && later.spaceBefore);
      if (hasSpace) text += ' ';
      // Otherwise a footnote mark behind an amount would become one of its digits.
      else if (raised && /[\p{L}\d.)]$/u.test(text)) text += '^';
    }
    text += piece.text;
    last = piece;
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** Joins two lines or cells of one text. A word that was divided at the end of a line is made whole. */
function joinWrapped(before: string, after: string, isKnown: (word: string) => boolean): string {
  if (before.endsWith('\u00ad')) return before.slice(0, -1) + after;
  const first = HYPHENATED.exec(lastWord(before))?.[1];
  const second = /^\p{Ll}{2,}/u.exec(after)?.[0];
  if (first && second && !/^(?:and|or|und|oder|bzw|y|et|e|en|of)$/.test(second)) {
    return (isKnown(`${first}-${second}`) ? before : before.slice(0, -1)) + after;
  }
  if (/[\p{L}\d]-$/u.test(before) && /^[\p{L}\d]/u.test(after) && !second) return before + after;
  return CJK.test(before.at(-1) ?? '') && CJK.test(after[0] ?? '') ? before + after : `${before} ${after}`;
}

// --- Columns of text -----------------------------------------------------------------------------

/** Places where many lines have a gap, best first. */
function findGutters(runs: readonly Run[]): number[] {
  const events: [number, number][] = [];
  const sorted = [...runs].sort((a, b) => a.y - b.y);
  let from = 0;
  for (const run of sorted) {
    const near = 0.6 * run.size;
    while (sorted[from]!.y < run.y - 2 * near) from += 1;
    let next = Infinity;
    for (let i = from; i < sorted.length && sorted[i]!.y < run.y + near; i += 1) {
      const other = sorted[i]!;
      if (other.x0 >= run.x1 && other.x0 < next && other.y > run.y - near) next = other.x0;
    }
    if (next < Infinity && next - run.x1 > RUN_GAP * run.size) events.push([run.x1, 1], [next, -1]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const spans: { x: number; count: number }[] = [];
  let count = 0;
  for (const [i, [x, change]] of events.entries()) {
    count += change;
    const next = events[i + 1];
    if (next && next[0] > x && count >= MIN_COLUMN_LINES) spans.push({ x: (x + next[0]) / 2, count });
  }
  const distance = median(runs.map((run) => run.size));
  const gutters: number[] = [];
  for (const { x } of spans.sort((a, b) => b.count - a.count)) {
    if (gutters.length === MAX_GUTTERS) break;
    if (gutters.every((other) => Math.abs(other - x) > distance)) gutters.push(x);
  }
  return gutters;
}

function wordCount(run: Run): number {
  const text = run.pieces.map((piece) => piece.text).join(' ');
  return CJK.test(text) ? text.length / 3 : (text.match(/\p{L}{2,}/gu)?.length ?? 0);
}

/** Lines of text that fill their column, unlike the cells of a table. */
function isColumn(runs: Run[], depth: number): boolean {
  if (runs.length < MIN_COLUMN_LINES) return false;
  if (runs.reduce((sum, run) => sum + wordCount(run), 0) < MIN_COLUMN_WORDS * runs.length) return false;
  const lines = toLines(runs).length;
  if (lines < MIN_COLUMN_LINES) return false;
  const width = Math.max(...runs.map((run) => run.x1)) - Math.min(...runs.map((run) => run.x0));
  if (runs.length <= 1.35 * lines && median(runs.map((run) => run.x1 - run.x0)) >= 0.6 * width) return true;
  return depth > 0 && splitColumns(runs, depth).length > 1;
}

/** A table with long texts is written row by row, so its rows come one after the other in the file. */
function splitRows(left: Run[], right: Run[]): Run[][] {
  const rows: { left: Run[]; right: Run[]; bottom: number }[] = [];
  for (const run of [...left, ...right].sort((a, b) => a.pieces[0]!.order - b.pieces[0]!.order)) {
    const side = left.includes(run) ? 'left' : 'right';
    let row = rows.at(-1);
    if (!row || (side === 'left' && row.right.length > 0 && run.y > row.bottom)) {
      row = { left: [], right: [], bottom: -Infinity };
      rows.push(row);
    }
    row[side].push(run);
    row.bottom = Math.max(row.bottom, run.y);
  }
  if (rows.length < 2 || rows.length > Math.min(left.length, right.length) / 2) return [left, right];
  return rows.flatMap((row) => [row.left, row.right]).filter((cell) => cell.length > 0);
}

/** For text next to a listing or a drawing with words: each was written on its own, on lines of its own. */
function standApart(left: Run[], right: Run[]): boolean {
  if (Math.min(left.length, right.length) < MIN_COLUMN_LINES) return false;
  const orders = (runs: Run[]) => runs.map((run) => run.pieces[0]!.order);
  const isFirst = (a: Run[], b: Run[]) => Math.max(...orders(a)) < Math.min(...orders(b));
  if (!isFirst(left, right) && !isFirst(right, left)) return false;
  const level = right.filter((run) => left.some((other) => Math.abs(other.y - run.y) < 0.1 * run.size));
  return level.length < 0.5 * right.length;
}

/** Divides lines into those that run across a gutter, such as a heading, and those in between. */
function toBands(runs: readonly Run[], gutter: number): { band: Run[]; isAcross: boolean }[] {
  const bands: { band: Run[]; isAcross: boolean }[] = [];
  for (const line of toLines(runs)) {
    const isAcross = line.runs.some((run) => run.x0 < gutter && run.x1 > gutter);
    const last = bands.at(-1);
    if (last?.isAcross === isAcross) last.band.push(...line.runs);
    else bands.push({ band: [...line.runs], isAcross });
  }
  return bands;
}

/** Divides a page into parts that are read one after the other, each of them line by line. */
function splitColumns(runs: Run[], depth = 4): Run[][] {
  if (depth === 0) return [runs];
  for (const gutter of findGutters(runs)) {
    const parts: Run[][] = [];
    let rest: Run[] = [];
    for (const { band, isAcross } of toBands(runs, gutter)) {
      const left = band.filter((run) => run.x1 <= gutter);
      const right = band.filter((run) => run.x0 >= gutter);
      const columns = isAcross ? 0 : [left, right].filter((side) => isColumn(side, depth - 1)).length;
      if (columns === 2 || (columns === 1 && standApart(left, right))) {
        parts.push(rest, ...splitRows(left, right));
        rest = [];
      } else {
        rest.push(...band);
      }
    }
    if (parts.length === 0) continue;
    return [...parts, rest].filter((part) => part.length > 0).flatMap((part) => splitColumns(part, depth - 1));
  }
  return [runs];
}

// --- Tables --------------------------------------------------------------------------------------

/** Where the columns of a table are divided: places that hardly any of its lines writes across. */
function findDividers(lines: readonly Line[]): number[] {
  const rows = lines.filter((line) => line.runs.length > 1);
  const size = median(rows.map((line) => line.size));
  const allowed = rows.length < 4 ? 0 : Math.max(1, Math.floor(rows.length / 8));
  const spans = rows.map((line) => {
    const joined: { x0: number; x1: number }[] = [];
    for (const piece of line.runs.flatMap((run) => run.pieces).sort(byX)) {
      const last = joined.at(-1);
      if (last && piece.x - last.x1 <= 0.3 * size) last.x1 = Math.max(last.x1, end(piece));
      else joined.push({ x0: piece.x, x1: end(piece) });
    }
    return joined;
  });
  const edges = [...new Set(spans.flat().flatMap((span) => [span.x0, span.x1]))].sort((a, b) => a - b);
  // For the room after each edge: how many more or fewer rows write across it, or on both sides of it.
  const at = new Map(edges.map((x, i) => [x, i]));
  const crossing = edges.map(() => 0);
  const surrounding = edges.map(() => 0);
  const count = (changes: number[], x0: number, x1: number) => {
    if (x1 <= x0) return;
    changes[at.get(x0)!]! += 1;
    changes[at.get(x1)!]! -= 1;
  };
  for (const row of spans) {
    for (const span of row) count(crossing, span.x0, span.x1);
    count(surrounding, row[0]!.x1, row.at(-1)!.x0);
  }
  const dividers: number[] = [];
  let best: { x: number; crossed: number; width: number } | null = null;
  let [crossed, around] = [0, 0];
  for (const [i, from] of edges.entries()) {
    const to = edges[i + 1];
    const x = to === undefined ? from : (from + to) / 2;
    crossed += crossing[i]!;
    around += surrounding[i]!;
    if (to === undefined || crossed > allowed || around < 2 || around <= crossed) {
      if (best) dividers.push(best.x);
      best = null;
      continue;
    }
    const width = to - from;
    if (width >= 0.3 * size && (!best || crossed < best.crossed || (crossed === best.crossed && width > best.width))) {
      best = { x, crossed, width };
    }
  }
  return dividers;
}

function toCells(line: Line, dividers: readonly number[]): Piece[][] {
  const cells: Piece[][] = Array.from({ length: dividers.length + 1 }, () => []);
  for (const run of line.runs) {
    let column = 0;
    let last: Piece | undefined;
    for (const piece of run.pieces) {
      // What runs across a divider stays in one cell.
      if (!last || piece.x - end(last) > 0.3 * line.size) {
        column = dividers.filter((x) => x <= piece.x + 0.1 * piece.size).length;
      }
      cells[column]!.push(piece);
      last = piece;
    }
  }
  return cells;
}

function cellText(pieces: readonly Piece[], rtl: boolean, isKnown: (word: string) => boolean): string {
  if (pieces.length === 0) return '';
  return groupLines(pieces)
    .map((line) => joinPieces(line, rtl))
    .reduce((before, after) => joinWrapped(before, after, isKnown));
}

function tableLines(lines: readonly Line[], dividers: readonly number[], rtl: boolean, isKnown: (word: string) => boolean): string[] {
  const texts: string[][] = [];
  for (const [i, line] of lines.entries()) {
    const cells = toCells(line, dividers).map((cell) => cellText(cell, rtl, isKnown));
    const filled = cells.flatMap((cell, column) => (cell ? [column] : []));
    const above = texts.at(-1);
    const [column] = filled;
    // The second line of a long cell
    if (
      above && filled.length === 1 && column! > 0 && above[column!] && !/^[\d.,\s%€$£+-]+$/.test(cells[column!]!) &&
      line.top - lines[i - 1]!.y <= WRAPPED * line.size
    ) {
      above[column!] = joinWrapped(above[column!]!, cells[column!]!, isKnown);
      continue;
    }
    texts.push(cells);
  }
  return texts.map((cells) => cells.join(CELL).replace(/ {2,}/g, ' ').replace(/[ |]+$/, '').trimStart());
}

// --- Lines and paragraphs ------------------------------------------------------------------------

/** The lines from `from` on that belong to one table. */
function tableAt(lines: readonly Line[], from: number): Line[] {
  const table: Line[] = [];
  let rows = 0;
  for (const line of lines.slice(from)) {
    const last = table.at(-1);
    if (last && line.top - last.y > 3.5 * line.size) break;
    if (line.runs.length < 2 && table.length - rows >= 3) break;
    table.push(line);
    if (line.runs.length > 1) rows = table.length;
  }
  table.length = rows;
  // Where there is more room than usual between two rows, something else starts.
  const gaps = table.map((line, i) => (i > 0 ? (line.top - table[i - 1]!.y) / line.size : 0));
  const wide = Math.max(2, 1.5 * median(gaps.slice(1)));
  const other = gaps.findIndex((gap) => gap > wide);
  return other > 0 ? table.slice(0, other) : table;
}

function lineText(line: Line, rtl: boolean): string {
  let text = '';
  for (const [i, run] of line.runs.entries()) {
    const before = line.runs[i - 1];
    if (before) text += run.y === before.y && run.x0 - before.x1 <= WIDE_GAP * line.size ? ' ' : CELL;
    text += joinPieces(run.pieces, rtl);
  }
  return text;
}

/** Text that is stretched to the full width of its column can have gaps like a table. */
function isText(line: Line): boolean {
  return line.runs.every((run, i) => i === 0 || (run.y === line.y && run.x0 - line.runs[i - 1]!.x1 < 1.6 * line.size));
}

/** Whether a line was only broken because the next word did not fit. */
function goesOn(line: Line, text: string, next: Line, nextText: string, right: number): boolean {
  const x0 = line.runs[0]!.x0;
  const x1 = line.runs.at(-1)!.x1;
  const next0 = next.runs[0]!.x0;
  if (LIST_ITEM.test(nextText) || Math.abs(line.size - next.size) > 0.12 * line.size) return false;
  if (x1 - x0 < MIN_PARAGRAPH_WIDTH * line.size) return false;
  if (next0 > x0 + 0.8 * line.size && !LIST_ITEM.test(text)) return false;
  if (HYPHENATED.test(lastWord(text)) && /^\p{Ll}/u.test(nextText)) return true;
  const firstWord = CJK.test(nextText[0] ?? '') ? 1 : nextText.split(' ', 1)[0]!.length;
  const wordWidth = ((next.runs.at(-1)!.x1 - next0) * firstWord) / nextText.length;
  return x1 + 0.2 * line.size + wordWidth > right - 0.3 * line.size;
}

function partText(runs: Run[], rtl: boolean, isKnown: (word: string) => boolean): string {
  const lines = toLines(runs);
  const gaps = lines.slice(1).map((line, i) => (line.top - lines[i]!.y) / line.size);
  const usualGap = Math.min(median(gaps.filter((gap) => gap > RUN_GAP && gap < 3)) || 1.2, 2.2);
  const out: string[] = [];
  let i = 0;
  let last: Line | undefined;
  const add = (text: string, line: Line) => {
    if (last && line.top - last.y > 1.3 * usualGap * Math.min(line.size, last.size)) out.push('');
    out.push(text);
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const table = line.runs.length > 1 ? tableAt(lines, i) : [];
    const dividers = table.length > 1 ? findDividers(table) : [];
    if (dividers.length > 0) {
      // The rest of a cell in the last row
      for (let next = lines[i + table.length]; next; next = lines[i + table.length]) {
        if (next.runs[0]!.x0 < dividers[0]! || next.runs.length > 1 || next.top - table.at(-1)!.y > WRAPPED * next.size) break;
        table.push(next);
      }
      const [first = '', ...rest] = tableLines(table, dividers, rtl, isKnown);
      add(first, line);
      out.push(...rest);
      last = table.at(-1);
      i += table.length;
      continue;
    }
    let text = lineText(line, rtl);
    let block = i;
    while (lines[block + 1] && lines[block + 1]!.top - lines[block]!.y <= 1.3 * usualGap * line.size) block += 1;
    const right = Math.max(...lines.slice(i, block + 1).map((l) => l.runs.at(-1)!.x1));
    let current = line;
    let currentText = text;
    while (i < block && isText(lines[i + 1]!)) {
      const next = lines[i + 1]!;
      const nextText = lineText(next, rtl);
      if (!goesOn(current, currentText, next, nextText, right)) break;
      text = joinWrapped(text, nextText, isKnown);
      current = next;
      currentText = nextText;
      i += 1;
    }
    add(text, line);
    last = current;
    i += 1;
  }
  return out.join('\n');
}

/** `isKnown` says whether the document has a word with this hyphen, as in "long-term". */
export function layoutText(pieces: readonly Piece[], rtl = false, isKnown: (word: string) => boolean = () => false): string {
  return splitColumns(toRuns(pieces))
    .map((part) => partText(part, rtl, isKnown))
    .join('\n\n');
}
