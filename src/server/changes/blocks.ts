import crypto from 'node:crypto';
import { CHANGE_LIMITS, type FileProblem } from '../../shared/changes.js';
import { TRAILER_OPENING } from '../orchestrator/trailer-json.js';
import type { Block, ChangeRulesFor, CreateBlockFilter, NewMark, ParseBlocks } from './types.js';

/*
 * How agents write a change: as blocks at the end of the answer. Every line that belongs to a block
 * and is not file text starts with a random mark, so it cannot be confused with a file that talks
 * about such blocks. No CLI has a tool that writes, so this text is all that an agent can do.
 */

const MARK_LETTERS = 'bcdfghjkmnpqrstvwxz23456789';
const MAX_ABOUT_CHARS = 300;
/** A path has at most 1024. Longer lines and longer lists would only take time to look through. */
const MAX_ASKED_CHARS = 1100;

export const newMark: NewMark = () =>
  `@@${Array.from({ length: 6 }, () => MARK_LETTERS[crypto.randomInt(MARK_LETTERS.length)]).join('')}`;

const FORM = (mark: string): string => `${mark} ABOUT src/total.js: One short sentence on what is different now.
${mark} CHANGE src/total.js
(the old lines)
${mark} TO
(the new lines)
${mark} END
${mark} ABOUT src/discount.js: One short sentence on what the new file is for.
${mark} NEW src/discount.js
(the whole text of the new file)
${mark} END
${mark} DELETE old.html`;

const openRule = (mark: string): string =>
  `You cannot open files yourself; their texts come with the message. If you need the text of a file that is not there, answer with nothing but one line for each file that you need:

${mark} OPEN src/cart.js

For a part of a long file, write the lines: ${mark} OPEN src/cart.js 400-900. You then get the texts and answer again. This works once.`;

export const changeRulesFor: ChangeRulesFor = ({ mark, changes, asText }) => {
  if (!changes) return asText ? openRule(mark) : '';
  return `You can suggest changes to the files of the project${asText ? '' : ', although you cannot write to them'}. Write each change as a block. The app takes the blocks out of your answer and shows them to the user file by file, and the user decides. So never say that something is changed, saved or tested.

All blocks come at the very end of your answer, after your last tool call; only a JSON block that you were asked for comes after them. The app reads every line that begins with ${mark}, so write this mark nowhere else, not even in a file. Blocks look exactly like this:

${FORM(mark)}

- Before the blocks, say in a few plain sentences what you suggest. The user sees changed files and not blocks, so do not write about blocks or repeat their text.
- Every file gets one ABOUT line, in the language of the user and in plain words for somebody who does not program.
- Every CHANGE and every NEW needs its own END line. No code fences around or inside a block, no line numbers, no "..." for lines that you leave out.
- CHANGE: copy the old lines from the file exactly and whole, with their spaces. Together they must be in the file only once, so add the line before or after them if needed. Change only what is needed. Several blocks for one file are used from top to bottom, each on the result of the one before.
- NEW is only for a file that does not exist yet. To move a file, or to write one completely new, use DELETE and then NEW.
- If one block of a file does not fit, nothing of that file is used.
- Write paths inside the project, such as src/total.js. ${
    asText ? 'If' : 'The folder that you read is a temporary copy, so never write its full path into a file. If'
  } a file needs the full path of the project, write a placeholder and tell the user.
- Hidden files and files with passwords or keys cannot be changed. Never write a password or key into a file.${asText ? `\n\n${openRule(mark)}` : ''}`;
};

/** A block that is not finished yet. */
interface Unfinished {
  kind: 'change' | 'new';
  path: string;
  /** The lines before `TO`. */
  old: string[];
  /** The lines after `TO`, or all lines of a new file. Null while `TO` is missing. */
  text: string[] | null;
  /** A line in it was not as it should be. It is read to its end and then not used. */
  broken: boolean;
}

const FENCE = /^[ \t]*(`{3,}|~{3,})([^`\n]*)\n?$/;
const FENCE_START = /^(`{1,2}|~{1,2}|`{3,}[^`\n]*|~{3,}[^\n]*)$/;
/** Files in which a fence can be the first and the last line. */
const HAS_FENCES = /\.(md|mdx|markdown|rmd|qmd|txt)$/i;

const isBlank = (line: string): boolean => line.trim() === '';
/** A line as it stands in a text: one line break at its end, whichever kind it had. */
const plainLine = (line: string): string => line.replace(/\r?\n$/, '');

const textOf = (lines: readonly string[]): string => lines.map((line) => `${plainLine(line)}\n`).join('');

function isFenced(lines: readonly string[]): boolean {
  const first = FENCE.exec(plainLine(lines[0] ?? ''));
  const last = FENCE.exec(plainLine(lines.at(-1) ?? ''));
  return lines.length > 1 && first !== null && last !== null && last[1] === first[1] && !last[2]!.trim();
}

/** Some models put the text of a file into a code fence, whatever the rules say. */
function withoutFence(path: string, ...parts: Array<readonly string[]>): Array<readonly string[]> {
  const written = parts.filter((lines) => lines.length > 0);
  if (HAS_FENCES.test(path) || !written.every(isFenced)) return parts;
  return parts.map((lines) => lines.slice(1, -1));
}

/**
 * Reads an answer while it arrives and separates its blocks from the text around them. Streaming
 * and parsing both go through here, so they can never disagree about what belongs to a block.
 */
class AnswerReader {
  readonly blocks: Block[] = [];
  readonly opens: string[] = [];
  readonly broken: FileProblem[] = [];

  /** The current line, for as long as it is not clear what it is. */
  private line = '';
  private kind: 'text' | 'inside' | 'mark' | null = null;
  private open: Unfinished | null = null;
  /**
   * Set after a block without an end: how many blocks were complete before it. What follows could
   * belong to it, so it is not shown, and a lone `END` later says that the blocks since then did.
   */
  private lostSince: number | null = null;
  private lost: string[] = [];
  private lineGoesOn = false;
  private readonly about = new Map<string, string>();

  /** Empty lines and the start of a code fence, which belong to a block if one comes next. */
  private held = '';
  private heldFence: string | null = null;
  /** The fence around the text that is shown now. */
  private shownFence: string | null = null;
  /** A fence was left out in front of a block, so its other end is left out too. */
  private hiddenFence = false;
  private anyShown = false;
  private gap = false;

  constructor(
    private readonly mark: string,
    private readonly copyDir: string,
  ) {}

  /** Takes the next piece and returns what can be shown of it now. */
  push(delta: string): string {
    let shown = '';
    for (let from = 0; from < delta.length; ) {
      const to = delta.indexOf('\n', from) + 1 || delta.length;
      shown += this.piece(delta.slice(from, to));
      from = to;
    }
    return shown;
  }

  end(): string {
    let shown = '';
    if (this.kind === null && this.line) {
      const start = this.line.trimStart();
      // The answer broke off in the middle of the mark.
      if (start.length > 2 && this.mark.startsWith(start)) this.line = '';
      else shown += this.lineEnds();
    } else if (this.kind === 'mark') shown += this.lineEnds();

    const rest = this.open ? (this.open.text ?? this.open.old) : this.lost;
    if (this.open) this.breakOpen();
    const trailer = trailerAtTheEnd(rest);
    if (trailer) shown += this.show(trailer);
    else if (!this.gap) {
      shown += this.held;
      this.held = '';
    }
    return shown;
  }

  private piece(part: string): string {
    const ends = part.endsWith('\n');
    let shown = '';
    if (this.kind === null) {
      this.line += part;
      if (ends) return this.lineEnds();
      this.kind = this.kindOfStart(this.line);
      if (this.kind === null || this.kind === 'mark') return '';
      part = this.line;
      this.line = '';
    }
    if (this.kind === 'mark') {
      this.line += part;
      return ends ? this.lineEnds() : '';
    }
    if (this.kind === 'inside') this.keep(part);
    else shown = this.show(part);
    if (ends) this.kind = null;
    return shown;
  }

  /** What an unfinished line is, once that is certain. */
  private kindOfStart(line: string): 'text' | 'inside' | 'mark' | null {
    const start = line.trimStart();
    if (start === '' || this.mark.startsWith(start)) return null;
    if (this.isMarkLine(start)) return 'mark';
    if (this.open || this.lostSince !== null) return 'inside';
    return FENCE_START.test(start) ? null : 'text';
  }

  private isMarkLine(start: string): boolean {
    return start.startsWith(this.mark) && /^(\s|$)/.test(start.slice(this.mark.length, this.mark.length + 1));
  }

  /** Decides about a line that was held back until its end. */
  private lineEnds(): string {
    const line = this.line;
    this.line = '';
    this.kind = null;
    if (this.isMarkLine(line.trimStart())) {
      this.readMarkLine(line.trim().slice(this.mark.length).trim());
      this.held = '';
      if (this.heldFence) this.hiddenFence = true;
      this.heldFence = null;
      this.gap = true;
      return '';
    }
    if (this.open || this.lostSince !== null) {
      this.keep(line);
      return '';
    }
    if (isBlank(line)) {
      this.held += line;
      return '';
    }
    const fence = FENCE.exec(line);
    if (!fence) return this.show(line);
    const closes = !fence[2]!.trim();
    const around = this.shownFence ?? this.heldFence;
    if (closes && this.hiddenFence && !around) {
      this.hiddenFence = false;
      return '';
    }
    if (around) {
      const shown = this.show(line);
      if (closes && fence[1]!.startsWith(around)) this.shownFence = null;
      return shown;
    }
    this.held += line;
    this.heldFence = fence[1]!;
    return '';
  }

  private show(part: string): string {
    let before = this.held;
    this.held = '';
    if (this.heldFence) this.shownFence = this.heldFence;
    this.heldFence = null;
    if (this.gap) {
      // Text goes on after a block, in a paragraph of its own.
      if (!this.anyShown) before = before.replace(/^\s*\n/, '');
      else if (!/^[ \t\r]*\n/.test(before)) before = `\n${before}`;
      this.gap = false;
    }
    this.anyShown = true;
    return before + part;
  }

  private keep(part: string): void {
    const lines = this.open ? (this.open.text ?? this.open.old) : this.lost;
    if (this.lineGoesOn) lines[lines.length - 1] += part;
    else lines.push(part);
    this.lineGoesOn = !part.endsWith('\n');
  }

  private readMarkLine(words: string): void {
    const [, first = '', rest = ''] = /^(\S*)\s*(.*)$/s.exec(words) ?? [];
    const verb = first.toUpperCase().replace(/:$/, '');
    const path = cleanPath(rest, this.copyDir);
    const open = this.open;

    if (verb === 'TO' || verb === 'END') {
      if (!open) {
        if (verb === 'END') this.endWithoutStart();
        else if (this.lostSince === null) {
          this.break('');
          this.lose();
        }
        return;
      }
      if (rest && path !== open.path && rest.toUpperCase() !== open.kind.toUpperCase()) open.broken = true;
      if (verb === 'TO') {
        if (open.text) open.broken = true;
        open.text ??= [];
      } else if (open.text && !open.broken) this.finish(open.path, open.text, open);
      else this.breakOpen();
      return;
    }

    if (open) {
      this.breakOpen();
      this.lose();
    }
    switch (verb) {
      case 'CHANGE':
      case 'NEW': {
        const kind = verb === 'NEW' ? 'new' : 'change';
        this.open = { kind, path, old: [], text: kind === 'new' ? [] : null, broken: false };
        return;
      }
      case 'DELETE':
        this.add({ kind: 'delete', path, about: this.takeAbout(path) });
        return;
      case 'OPEN':
        this.ask(path.slice(0, MAX_ASKED_CHARS));
        return;
      case 'ABOUT': {
        const [, of = rest, text = ''] = /^(.*?):\s+(.*)$/s.exec(rest) ?? [];
        this.about.set(cleanPath(of, this.copyDir), text);
        return;
      }
      default:
        this.break(path || cleanPath(first, this.copyDir));
        this.lose();
    }
  }

  private finish(path: string, text: readonly string[], { kind, old }: Unfinished): void {
    this.open = null;
    const about = this.takeAbout(path);
    const [before = [], after = []] = withoutFence(path, old, text);
    if (kind === 'new') this.add({ kind, path, text: textOf(after), about });
    else this.add({ kind, path, old: textOf(before), text: textOf(after), about });
  }

  private takeAbout(path: string): string {
    const text = this.about.get(path) ?? '';
    this.about.delete(path);
    return (this.copyDir ? text.replaceAll(`${this.copyDir}/`, '') : text)
      .replace(/[\s\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
      .trim()
      .slice(0, MAX_ABOUT_CHARS);
  }

  private add(block: Block): void {
    if (!block.path) this.broken.push({ path: '', why: 'bad_name' });
    else if (block.path.endsWith('/')) this.broken.push({ path: block.path, why: 'not_a_file' });
    else this.blocks.push(block);
  }

  private ask(file: string): void {
    if (file && this.opens.length < CHANGE_LIMITS.blocks && !this.opens.includes(file)) this.opens.push(file);
  }

  private break(path: string): void {
    this.broken.push({ path, why: 'not_closed' });
  }

  private breakOpen(): void {
    this.break(this.open!.path);
    this.open = null;
  }

  private lose(): void {
    this.lostSince ??= this.blocks.length;
  }

  /** The text of a block contained block lines, so what looked like blocks was a part of it. */
  private endWithoutStart(): void {
    const texts = this.blocks.findLastIndex((block) => block.kind !== 'delete');
    const from = this.lostSince ?? Math.max(texts, 0);
    const inside = this.blocks.splice(from);
    for (const { path } of inside) this.break(path);
    if (inside.length === 0 && this.lostSince === null) this.break('');
    this.lostSince = null;
    this.lost = [];
  }
}

/** The path inside the project, as far as that can be said without looking at the folder. */
function cleanPath(written: string, copyDir: string): string {
  let path = written.trim().replace(/^(["'`])(.*)\1$/s, '$2').trim();
  if (copyDir && path.startsWith(`${copyDir}/`)) path = path.slice(copyDir.length + 1);
  // What still starts with a slash leads out of the project, and the path rules say so.
  if (path.startsWith('/')) return path;
  const clean = path.split('/').filter((part) => part !== '' && part !== '.').join('/');
  // With a slash at its end it names a folder. Without the slash it would name a file nobody spoke of.
  return clean && /\/\.?$/.test(path) ? `${clean}/` : clean;
}

/** The JSON trailer of a team answer, when a block before it was never closed. */
function trailerAtTheEnd(lines: readonly string[]): string {
  const start = lines.findLastIndex((line) => TRAILER_OPENING.test(line));
  if (start < 0) return '';
  const end = lines.findLastIndex((line) => !isBlank(line));
  const closes = FENCE.exec(plainLine(lines[end]!));
  return end > start && closes && !closes[2]!.trim() ? lines.slice(start).join('') : '';
}

export const createBlockFilter: CreateBlockFilter = (mark) => {
  const reader = new AnswerReader(mark, '');
  return { push: (delta) => reader.push(delta), end: () => reader.end() };
};

export const parseBlocks: ParseBlocks = (text, { mark, copyDir }) => {
  const reader = new AnswerReader(mark, copyDir.replace(/\/+$/, ''));
  const all = reader.push(text) + reader.end();
  const { blocks, opens, broken } = reader;
  const found = blocks.length + broken.length + opens.length > 0;
  const shown = found ? all.trimEnd() : all;
  if (blocks.length + broken.length > CHANGE_LIMITS.blocks) {
    return { shown, blocks: [], tooMany: true, opens: [], broken: [] };
  }
  // One bad block fails its file, also when the others would fit.
  const bad = new Set(broken.map(({ path }) => path.normalize('NFC')));
  return {
    shown,
    blocks: blocks.filter(({ path }) => !bad.has(path.normalize('NFC'))),
    tooMany: false,
    opens: opens.slice(0, CHANGE_LIMITS.blocks),
    broken: broken.filter(({ path, why }, at) => broken.findIndex((b) => b.path === path && b.why === why) === at),
  };
};
