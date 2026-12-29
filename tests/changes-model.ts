import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';
import type { FileRef } from '../src/shared/changes.js';

/*
 * A simple picture of what the owner expects of suggested changes, written without the code of the
 * app: a folder, what waits in each conversation, and what was applied. Random steps are done in the
 * app and in the picture, and then the whole folder and the saved changes have to be the same.
 */

export type Random = () => number;
/** The same numbers for the same seed (mulberry32). */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const oneOf = <T>(random: Random, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
/** Some of a list, each with this chance. */
export const pick = <T>(random: Random, list: readonly T[], part: number): T[] => list.filter(() => random() < part);

const NAMES = [
  'a.txt', 'src/b.js', 'src/deep/c.md', 'src/deep/er/d.txt', 'Gr\u00fc\u00dfe/\u00e4 \u00f6.txt', 'e\u0301/accent.txt',
  'smile \u{1F600}.txt', `it's "said".txt`, '-dash.txt', '#1 [x] $(y).txt', `${'long'.repeat(30)}.txt`, 'run.sh', 'new/one.txt',
  'new/two/three.txt',
];

// --- The folder ----------------------------------------------------------------

type Entry = { kind: 'file'; text: string; mode: number } | { kind: 'folder' } | { kind: 'link'; to: string };
type Folder = Map<string, Entry>;

/** Everything that is in a folder. Texts are kept byte by byte. */
export function lookAt(folder: string): Folder {
  const found: Folder = new Map();
  const names = (fs.readdirSync(folder, { recursive: true }) as string[]).sort();
  for (const name of names) {
    const stat = fs.lstatSync(path.join(folder, name));
    if (stat.isSymbolicLink()) found.set(name, { kind: 'link', to: fs.readlinkSync(path.join(folder, name)) });
    else if (stat.isDirectory()) found.set(name, { kind: 'folder' });
    else {
      const text = fs.readFileSync(path.join(folder, name)).toString('latin1');
      found.set(name, { kind: 'file', text, mode: stat.mode & 0o777 });
    }
  }
  return found;
}

const bytes = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');
const parents = (name: string): string[] => name.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));

/** The text of a file as an agent may get it, null when there is none, or why it may not be read. */
function textIn(folder: Folder, name: string): string | null | { refused: true } {
  for (const parent of parents(name)) {
    const entry = folder.get(parent);
    if (!entry) return null;
    if (entry.kind !== 'folder') return { refused: true };
  }
  const entry = folder.get(name);
  if (!entry) return null;
  if (entry.kind !== 'file' || entry.text.includes('\0')) return { refused: true };
  return Buffer.from(entry.text, 'latin1').toString('utf8');
}

// --- What an agent does ----------------------------------------------------------

export interface Report {
  /** Every text in the copy, as the agent found it. */
  seen: Record<string, string>;
  /** What it made of them; null for a file that it deleted. */
  made: Record<string, string | null>;
}

let lineNumber = 0;
const newLine = (who: string): string => `${who} line ${(lineNumber += 1)} \u00e4\u{1F600}`;
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const bodyOf = (line: string): string => line.replace(/\r?\n$/, '').replace(/^\uFEFF/, '');
const endOf = (line: string | undefined): string => /\r?\n$/.exec(line ?? '')?.[0] ?? '';

/** One change to the lines of a text, with the block that asks for it. */
function changeLines(random: Random, text: string, who: string): { text: string; old: string; now: string } | null {
  const lines = linesOf(text);
  if (lines.length === 0) return null;
  const at = Math.floor(random() * lines.length);
  const line = lines[at]!;
  const mark = line.startsWith('\uFEFF') ? '\uFEFF' : '';
  const what = random();
  const added = newLine(who);
  if (what < 0.5) {
    return { text: lines.with(at, mark + added + endOf(line)).join(''), old: bodyOf(line), now: added };
  }
  if (what < 0.75 || lines.length < 2) {
    const end = endOf(line);
    const both = end ? [line, added + end] : [line + (endOf(lines[0]) || '\n'), added];
    return { text: lines.toSpliced(at, 1, ...both).join(''), old: bodyOf(line), now: `${bodyOf(line)}\n${added}` };
  }
  // A line goes, named together with the one before or after it.
  const first = Math.max(at - 1, 0);
  const gone = at === 0 ? 0 : at;
  const [one, two] = [bodyOf(lines[first]!), bodyOf(lines[first + 1]!)];
  const left = gone === first ? two : one;
  const rest = lines.toSpliced(gone, 1).join('');
  return { text: gone === 0 ? mark + rest : rest, old: `${one}\n${two}`, now: left };
}

/** An agent that changes up to four files of its copy. Returns the end of its answer, too. */
export function workOn(random: Random, dir: string, mark: string, who: string): Report & { blocks: string } {
  const seen: Report['seen'] = {};
  for (const [name, entry] of lookAt(dir)) {
    if (entry.kind === 'file') seen[name] = Buffer.from(entry.text, 'latin1').toString('utf8');
  }
  const made: Report['made'] = {};
  const blocks: string[] = [];
  for (let i = 0; i < 1 + Math.floor(random() * 4); i += 1) {
    const name = oneOf(random, random() < 0.5 ? NAMES.slice(0, 5) : [...new Set([...NAMES, ...Object.keys(seen)])]);
    if (name in made) continue;
    const text = seen[name];
    if (text === undefined) {
      const lines = Array.from({ length: Math.floor(random() * 4) }, () => newLine(who));
      made[name] = lines.map((line) => `${line}\n`).join('');
      blocks.push(`${mark} NEW ${name}`, ...lines, `${mark} END`);
    } else if (random() < 0.3) {
      made[name] = null;
      blocks.push(`${mark} DELETE ${name}`);
    } else {
      let now = text;
      for (let j = 0; j < 1 + Math.floor(random() * 2); j += 1) {
        const change = changeLines(random, now, who);
        if (!change) continue;
        now = change.text;
        blocks.push(`${mark} CHANGE ${name}`, change.old, `${mark} TO`, change.now, `${mark} END`);
      }
      if (now !== text) made[name] = now;
    }
  }
  return { seen, made, blocks: blocks.join('\n') };
}

// --- What is saved ---------------------------------------------------------------

export interface Row {
  path: string;
  before: string | null;
  after: string | null;
  digest: string;
  seen: boolean;
  leftOut: boolean;
  clash: boolean;
}
type Rows = Map<string, Row>;
interface Saved {
  id: string;
  status: string;
  rows: Rows;
}

/** The changes of a conversation as they are in the database, read without the app. */
export function savedIn(database: string, thread: string): Saved[] {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const sets = db.prepare('SELECT id, status FROM change_sets WHERE thread_id = ? ORDER BY number').all(thread);
    return sets.map((set) => ({ id: String(set.id), status: String(set.status), rows: rowsIn(db, String(set.id)) }));
  } finally {
    db.close();
  }
}

export function statusIn(database: string, set: string): string {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    return String(db.prepare('SELECT status FROM change_sets WHERE id = ?').get(set)?.status);
  } finally {
    db.close();
  }
}

function rowsIn(db: DatabaseSync, set: string): Rows {
  const rows = db.prepare('SELECT * FROM changed_files WHERE set_id = ? ORDER BY path').all(set) as Array<Record<string, unknown>>;
  return new Map(
    rows.map((row) => [
      String(row.path),
      {
        path: String(row.path),
        before: row.before_text as string | null,
        after: row.after_text as string | null,
        digest: String(row.digest),
        seen: row.seen_digest === row.digest,
        leftOut: row.left_out === 1,
        clash: row.state === 'clash',
      },
    ]),
  );
}

// --- Joining, checked without knowing how the app does it --------------------------

/** Every line of these texts is there only once, so sets of lines say what each side did. */
function checkJoined(old: Row, real: string, now: Row | undefined): void {
  const [base, mine, theirs] = [old.before!, old.after!, real].map((text) => linesOf(text).map(bodyOf)) as [string[], string[], string[]];
  const at = (lines: string[]): number[] => {
    // Where, in lines of the first text, something was taken away or added.
    const places = base.flatMap((line, i) => (lines.includes(line) ? [] : [i]));
    lines.forEach((line, i) => {
      if (base.includes(line)) return;
      const before = lines.slice(0, i).findLast((l) => base.includes(l));
      places.push(before === undefined ? 0 : base.indexOf(before) + 1);
    });
    return places;
  };
  if (now?.clash) {
    const [a, b] = [at(mine), at(theirs)];
    const sameEnds = linesOf(old.before!).at(-1) === linesOf(real).at(-1);
    const near = a.some((x) => b.some((y) => Math.abs(x - y) <= 3));
    if (!near && sameEnds) throw new Error(`Two changes far from each other were not joined: ${old.path}`);
    return;
  }
  const wanted = [
    ...base.filter((line) => mine.includes(line) && theirs.includes(line)),
    ...mine.filter((line) => !base.includes(line)),
    ...theirs.filter((line) => !base.includes(line) && !mine.includes(line)),
  ].sort();
  const joined = linesOf(now ? now.after! : real).map(bodyOf);
  expect([...joined].sort(), `both sides of ${old.path}`).toEqual(wanted);
  for (const side of [mine, theirs]) {
    const kept = joined.filter((line) => side.includes(line));
    expect(kept, `the order of lines in ${old.path}`).toEqual(side.filter((line) => joined.includes(line)));
  }
  if (now) expect(now.before).toBe(real);
}

/** A waiting change after the app has compared it with the folder. */
function checkRenewed(old: Row, folder: Folder, now: Row | undefined, lookedAt: ReadonlySet<string>): void {
  const real = textIn(folder, old.path);
  const why = `the waiting change to ${old.path}`;
  if (now) expect(now.leftOut, why).toBe(old.leftOut);
  if (real === old.before) return expect(now, why).toEqual({ ...old, clash: false });
  if (real === old.after) return expect(now, why).toBeUndefined();
  if (typeof real !== 'string' || old.before === null || old.after === null) {
    return expect(now, why).toEqual({ ...old, clash: true });
  }
  if (now?.clash) expect(now, why).toEqual({ ...old, clash: true });
  if (now?.seen) expect(lookedAt, `${why} was looked at`).toContain(now.digest);
  checkJoined(old, real, now);
}

// --- The picture -------------------------------------------------------------------

interface Applied {
  id: string;
  rows: Rows;
  /** Permissions of files that were deleted. */
  modes: Map<string, number>;
  made: string[];
  undone: boolean;
}

export class Picture {
  /** What waits, by conversation. */
  waiting = new Map<string, { id: string; rows: Rows }>();
  applied: Applied[] = [];
  /** Versions that the owner has seen at some time. */
  readonly lookedAt = new Set<string>();

  constructor(public folder: Folder) {}

  copy(): Picture {
    const copy = new Picture(new Map(this.folder));
    copy.waiting = new Map([...this.waiting].map(([thread, set]) => [thread, { id: set.id, rows: new Map(set.rows) }]));
    copy.applied = this.applied.map((set) => ({ ...set }));
    for (const digest of this.lookedAt) copy.lookedAt.add(digest);
    return copy;
  }

  rowsOf(thread: string): Rows {
    return this.waiting.get(thread)?.rows ?? new Map();
  }

  private keep(thread: string, saved: Saved | undefined): void {
    if (saved) this.waiting.set(thread, { id: saved.id, rows: saved.rows });
    else this.waiting.delete(thread);
  }

  /** An agent has worked on a copy, and its changes wait. */
  suggested(thread: string, report: Report, saved: Saved | undefined): void {
    const old = this.rowsOf(thread);
    const now = saved?.rows ?? new Map<string, Row>();
    const seen = new Map(Object.entries(report.seen));
    for (const name of new Set([...this.folder.keys(), ...old.keys(), ...seen.keys(), ...now.keys()])) {
      const real = textIn(this.folder, name);
      const [row, next, inCopy] = [old.get(name), now.get(name), seen.get(name) ?? null];
      const own = typeof real === 'object' && real ? null : real;
      // Nothing can be written where the owner has a link, a folder or a picture.
      const made = real === own ? report.made[name] : undefined;
      if (made === undefined) {
        if (row) checkRenewed(row, this.folder, next, this.lookedAt);
        else expect(next, `a change to ${name}`).toBeUndefined();
        const shown = next && !next.leftOut && !next.clash ? next.after : own;
        expect(inCopy, `the copy of ${name}`).toBe(shown);
        continue;
      }
      if (!row || row.leftOut) expect(inCopy, `the copy of ${name}`).toBe(own);
      else if (inCopy !== own) {
        // The change that waits is in the copy, joined with what the owner did.
        if (row.before === own) expect(inCopy, `the copy of ${name}`).toBe(row.after);
        else checkJoined(row, own!, { ...row, before: own, after: inCopy, clash: false });
      }
      if (made === own) expect(next, `the change to ${name}`).toBeUndefined();
      else expect(next, `the change to ${name}`).toMatchObject({ before: own, after: made, leftOut: false, clash: false });
      if (next?.seen) expect(this.lookedAt, `${name} was looked at`).toContain(next.digest);
    }
    this.keep(thread, saved);
  }

  /** The app has compared what waits with the folder, or it did not come to that. */
  renewed(thread: string, saved: Saved | undefined): void {
    for (const [name, row] of this.rowsOf(thread)) {
      const next = saved?.rows.get(name);
      if (JSON.stringify(next) !== JSON.stringify(row)) checkRenewed(row, this.folder, next, this.lookedAt);
    }
    expect([...(saved?.rows.keys() ?? [])].filter((name) => !this.rowsOf(thread).has(name)), 'new changes').toEqual([]);
    this.keep(thread, saved);
  }

  looked(thread: string, name: string, keep: boolean): void {
    const rows = this.rowsOf(thread);
    this.lookedAt.add(rows.get(name)!.digest);
    rows.set(name, { ...rows.get(name)!, seen: true, leftOut: !keep });
  }

  discarded(thread: string): void {
    this.waiting.delete(thread);
  }

  /** Whether the folder is still as it was when this was suggested. */
  fits(row: Row): boolean {
    return textIn(this.folder, row.path) === row.before;
  }

  /** The files that keep these ones from being applied, for the first reason that counts. */
  private inTheWay(thread: string, files: readonly FileRef[]): { unseen: string[]; changed: string[] } {
    const rows = this.rowsOf(thread);
    const unseen = files.filter(({ path: name, digest }) => {
      const row = rows.get(name);
      return !row || row.digest !== digest || row.leftOut || row.clash || !row.seen;
    });
    const changed = files.filter(({ path: name }) => textIn(this.folder, name) !== rows.get(name)?.before);
    return { unseen: unseen.map((f) => f.path), changed: changed.map((f) => f.path) };
  }

  /** The owner said yes to these files. `saved`: what waits in the conversation afterwards. */
  appliedFiles(thread: string, files: readonly FileRef[], worked: boolean, saved: Saved | undefined): void {
    const set = this.waiting.get(thread)!;
    const { unseen, changed } = this.inTheWay(thread, files);
    expect(worked, `applied although ${JSON.stringify({ unseen, changed })}`).toBe(unseen.length + changed.length === 0);
    if (!worked) {
      const checked = unseen.length > 0 ? [] : changed;
      for (const [name, row] of set.rows) {
        if (checked.includes(name)) checkRenewed(row, this.folder, saved?.rows.get(name), this.lookedAt);
        else expect(saved?.rows.get(name), name).toEqual(row);
      }
      return this.keep(thread, saved);
    }
    const rows: Rows = new Map(files.map(({ path: name }) => [name, set.rows.get(name)!]));
    this.write(set.id, rows);
    const rest = new Map([...set.rows].filter(([name]) => !rows.has(name)));
    const left = [...rest.values()].some((row) => !row.leftOut) ? rest : new Map();
    expect(saved?.rows ?? new Map(), 'what goes on waiting').toEqual(left);
    this.keep(thread, saved);
  }

  /** Puts the new texts into the picture of the folder. */
  write(id: string, rows: Rows): void {
    const applied: Applied = { id, rows, modes: new Map(), made: [], undone: false };
    for (const { path: name, after } of rows.values()) {
      const old = this.folder.get(name);
      if (old?.kind === 'file') applied.modes.set(name, old.mode);
      if (after === null) this.folder.delete(name);
      else applied.made.push(...this.put(name, after, old?.kind === 'file' ? old.mode : 0o644));
    }
    this.applied.push(applied);
  }

  private put(name: string, text: string, mode: number): string[] {
    const made = parents(name).filter((parent) => !this.folder.has(parent));
    for (const parent of made) this.folder.set(parent, { kind: 'folder' });
    this.folder.set(name, { kind: 'file', text: bytes(text), mode });
    return made;
  }

  canUndo(set: Applied): boolean {
    return [...set.rows.values()].every((row) => textIn(this.folder, row.path) === row.after);
  }

  undoneFiles(set: Applied, worked: boolean): void {
    expect(worked, 'undone').toBe(this.canUndo(set));
    if (!worked) return;
    const mine = this.applied.find((one) => one.id === set.id)!;
    this.applied[this.applied.indexOf(mine)] = { ...mine, undone: true };
    for (const { path: name, before } of set.rows.values()) {
      const now = this.folder.get(name);
      if (before === null) this.folder.delete(name);
      else this.put(name, before, now?.kind === 'file' ? now.mode : set.modes.get(name)!);
    }
    this.removeEmpty(set.made);
  }

  /** The owner has done something to this place. */
  changedByHand(name: string, entry: Entry | undefined): void {
    if (!entry) return void this.folder.delete(name);
    // A folder that the app had made stays when something of the owner is in it.
    for (const parent of parents(name)) if (!this.folder.has(parent)) this.folder.set(parent, { kind: 'folder' });
    this.folder.set(name, entry);
  }

  removeEmpty(made: readonly string[]): void {
    for (const folder of [...made].sort().reverse()) {
      const isEmpty = ![...this.folder.keys()].some((name) => name.startsWith(`${folder}/`));
      if (isEmpty && this.folder.get(folder)?.kind === 'folder') this.folder.delete(folder);
    }
  }
}

// --- What the owner does in the folder -----------------------------------------------

const PICTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]);

/** The files at the beginning, and beside the folder one that links lead to. */
export function furnish(folder: string, outside: string): void {
  const files: Record<string, string | Buffer> = {
    'a.txt': 'a 1\na 2\na 3\na 4\na 5\na 6\na 7\na 8\n',
    'src/b.js': 'b 1\r\nb 2\r\nb 3\r\nb 4\r\nb 5\r\nb 6\r\n',
    'src/deep/c.md': '\uFEFFc 1\nc 2\nc 3\nc 4\nc 5\nc 6',
    'Gr\u00fc\u00dfe/\u00e4 \u00f6.txt': '\u00e4 1\n\u00e4 2\n\u00e4 3\n',
    'e\u0301/accent.txt': 'e 1\r\ne 2',
    'smile \u{1F600}.txt': '',
    'run.sh': '#!/bin/sh\necho 1\necho 2\necho 3\necho 4\n',
    '-dash.txt': 'only one line',
    'picture.png': PICTURE,
  };
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
  fs.chmodSync(path.join(folder, 'run.sh'), 0o755);
  fs.chmodSync(path.join(folder, '-dash.txt'), 0o600);
  fs.mkdirSync(path.join(outside, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'inner/other.txt'), 'not in the folder\n');
  fs.symlinkSync(path.join(outside, 'inner/other.txt'), path.join(folder, 'link.txt'));
  fs.symlinkSync(path.join(outside, 'inner'), path.join(folder, 'linked'));
}

/** Saves a file as an editor does: written beside the folder first, then moved to its place. */
function save(file: string, text: string | Buffer, mode: number): void {
  const beside = path.join(path.dirname(file), `~${process.pid}`);
  fs.writeFileSync(beside, text);
  fs.chmodSync(beside, mode);
  fs.renameSync(beside, file);
}

export interface Hand {
  what: string;
  /** The place in the folder that is changed. */
  name: string;
  act: () => void;
}

/** What the owner does by hand. Returns the step, so that it can be done at the right moment. */
export function byHand(random: Random, folder: string, picture: Picture, outside: string): Hand {
  const waiting = [...picture.waiting.values()].flatMap((set) => [...set.rows.values()]);
  const written = picture.applied.filter((set) => !set.undone).flatMap((set) => [...set.rows.keys()]);
  const files = [...picture.folder].flatMap(([name, entry]) => (entry.kind === 'file' && name !== 'picture.png' ? [name] : []));
  const name = oneOf(random, random() < 0.6 && waiting.length > 0 ? waiting.map((row) => row.path) : [...files, ...written, ...NAMES]);
  const file = path.join(folder, name);
  const entry = picture.folder.get(name);
  const blocked = parents(name).some((parent) => picture.folder.has(parent) && picture.folder.get(parent)!.kind !== 'folder');
  if (blocked) {
    const parent = parents(name).find((one) => picture.folder.get(one)?.kind !== 'folder')!;
    return { what: `clear ${parent}`, name: parent, act: () => fs.rmSync(path.join(folder, parent), { recursive: true }) };
  }
  const make = (): void => void fs.mkdirSync(path.dirname(file), { recursive: true });
  const what = random();
  if (entry && entry.kind !== 'file') return { what: `remove ${name}`, name, act: () => fs.rmSync(file, { recursive: true }) };
  if (!entry) {
    // The same as an agent wants, or something else.
    const same = waiting.find((row) => row.path === name && row.after !== null)?.after;
    const text = what < 0.3 && same !== undefined && same !== null ? same : `${newLine('owner')}\n`;
    return { what: `make ${name}`, name, act: () => (make(), save(file, text, 0o640)) };
  }
  const deleted = waiting.some((row) => row.path === name && row.after === null);
  if (what < 0.1) return { what: `delete ${name}`, name, act: () => fs.rmSync(file) };
  const mode = oneOf(random, [0o600, 0o644, 0o755, 0o444]);
  if (what < (deleted ? 0.6 : 0.25)) return { what: `permissions of ${name}`, name, act: () => fs.chmodSync(file, mode) };
  if (what < 0.3) return { what: `folder instead of ${name}`, name, act: () => (fs.rmSync(file), fs.mkdirSync(file), fs.writeFileSync(`${file}/x`, 'x')) };
  if (what < 0.35) return { what: `link instead of ${name}`, name, act: () => (fs.rmSync(file), fs.symlinkSync(path.join(outside, 'inner/other.txt'), file)) };
  if (what < 0.4) return { what: `picture in ${name}`, name, act: () => save(file, PICTURE, entry.mode) };
  if (what < 0.45) return { what: `empty ${name}`, name, act: () => save(file, '', entry.mode) };
  if (what < 0.5) return { what: `touch ${name}`, name, act: () => fs.utimesSync(file, new Date(), new Date()) };
  const row = waiting.find((one) => one.path === name);
  if (what < 0.6 && row?.after) return { what: `the same by hand in ${name}`, name, act: () => save(file, row.after!, entry.mode) };
  const text = Buffer.from(entry.text, 'latin1').toString('utf8');
  const changed = entry.text.includes('\0') ? null : changeLines(random, text, 'owner');
  return { what: `edit ${name}`, name, act: () => save(file, changed?.text ?? `${newLine('owner')}\n`, entry.mode) };
}
