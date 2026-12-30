/**
 * Reads the head of a library file or of a skill: the lines between two `---`. It knows the forms such
 * files use and no others, so nothing in them can stand for something else than its text:
 *
 *   key: value · key: "quoted" · key: [a, b] · `- item` below a key · `|` and `>` blocks ·
 *   and all of these once more, one level below a key.
 *
 * Every value is text, also `5` and `true`.
 */
export type FrontMatterValue = string | string[];
export type FrontMatterHead = Record<string, FrontMatterValue | Record<string, FrontMatterValue>>;

export interface FrontMatter {
  head: FrontMatterHead;
  /** What stands below the head, without empty lines around it. */
  body: string;
  /** `lenient` only: the keys, or the lines without one, that could not be read. */
  leftOut: string[];
}

export class FrontMatterError extends Error {
  constructor(
    /** Counts from 1, in the whole file. */
    readonly line: number,
    problem: string,
  ) {
    super(`Line ${line}: ${problem}`);
    this.name = 'FrontMatterError';
  }
}

interface Line {
  number: number;
  indent: number;
  text: string;
  raw: string;
}

const KEY = /^([A-Za-z0-9_][\w.-]*):(?: +(.*))?$/;
const BLOCK = /^([|>])[+-]?(?: +#.*)?$/;
/** What means more than its text in YAML when it comes first. */
const SPECIAL = /^[&*!{}%@`|>,\]?]|^- /;
const LONGEST_NAME = 60;

/**
 * `lenient` is for files from elsewhere: what cannot be read is skipped and named in `leftOut`, and a
 * file without a head is all body. Without it such a file is refused with the line.
 */
export function readFrontMatter(file: string, { lenient = false }: { lenient?: boolean } = {}): FrontMatter {
  const rows = file.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const isMark = (row: string | undefined) => row?.trimEnd() === '---';
  const end = isMark(rows[0]) ? rows.findIndex((row, i) => i > 0 && isMark(row)) : -1;
  if (end < 0) {
    if (!lenient) throw new FrontMatterError(1, 'The file has to begin with a head between two lines "---".');
    return { head: {}, body: withoutEmptyEnds(rows), leftOut: [] };
  }
  const lines = rows.slice(1, end).map((raw, i): Line => {
    const text = raw.trim();
    return { number: i + 2, indent: raw.length - raw.trimStart().length, text, raw };
  });
  const reader = new HeadReader(lines, lenient);
  return { head: reader.read(), body: withoutEmptyEnds(rows.slice(end + 1)), leftOut: reader.leftOut };
}

function withoutEmptyEnds(rows: readonly string[]): string {
  const first = rows.findIndex((row) => row.trim() !== '');
  return first < 0 ? '' : rows.slice(first).join('\n').trimEnd();
}

const isNothing = ({ text }: Line): boolean => text === '' || text.startsWith('#');

class HeadReader {
  readonly leftOut: string[] = [];
  private at = 0;

  constructor(
    private readonly lines: readonly Line[],
    private readonly lenient: boolean,
  ) {}

  read(): FrontMatterHead {
    return this.map(0, true);
  }

  /** The keys at this depth. Only the top level may have keys below a key. */
  private map(indent: number, isTop: true): FrontMatterHead;
  private map(indent: number, isTop: false): Record<string, FrontMatterValue>;
  private map(indent: number, isTop: boolean): FrontMatterHead {
    const found: FrontMatterHead = Object.create(null) as FrontMatterHead;
    for (let line = this.next(); line && line.indent >= indent; line = this.next()) {
      const [, key, rest] = KEY.exec(line.text) ?? [];
      try {
        if (line.indent > indent || line.raw.slice(0, line.indent).includes('\t')) {
          throw new FrontMatterError(line.number, 'This line is further in than the one above it, or uses a tab.');
        }
        if (!key) throw new FrontMatterError(line.number, 'Expected "key: value".');
        if (key in found) throw new FrontMatterError(line.number, `"${key}" stands here twice.`);
        this.at += 1;
        found[key] = this.value(line, withoutComment(rest ?? ''), isTop);
      } catch (err) {
        if (!this.lenient || !(err instanceof FrontMatterError)) throw err;
        this.leftOut.push(key ?? line.text.slice(0, LONGEST_NAME));
        this.skip(line);
      }
    }
    return found;
  }

  private value(line: Line, rest: string, isTop: boolean): FrontMatterHead[string] {
    const block = BLOCK.exec(rest);
    if (block) return this.block(line.indent, block[1] === '>');
    if (rest) return this.scalarOrList(line, rest);

    const below = this.next();
    if (below?.text.startsWith('- ') && below.indent >= line.indent) return this.items(below.indent);
    if (!below || below.indent <= line.indent) return '';
    if (!isTop) throw new FrontMatterError(below.number, 'Only one level below a key can be read.');
    return this.map(below.indent, false);
  }

  private scalarOrList(line: Line, rest: string): FrontMatterValue {
    if (rest.startsWith('[')) return readList(line, rest);
    if (rest.startsWith('"') || rest.startsWith("'")) return readQuoted(line, rest);
    // Plain text may go on in the lines below, further in.
    const parts = [readPlain(line, rest)];
    for (let more = this.next(); more && more.indent > line.indent; more = this.next()) {
      parts.push(readPlain(more, withoutComment(more.text)));
      this.at += 1;
    }
    return parts.join(' ');
  }

  private items(indent: number): string[] {
    const items: string[] = [];
    for (let line = this.next(); line?.indent === indent && line.text.startsWith('- '); line = this.next()) {
      items.push(readScalar(line, withoutComment(line.text.slice(2).trim())));
      this.at += 1;
    }
    const line = this.next();
    if (line && line.indent > indent) throw new FrontMatterError(line.number, 'Expected "- item".');
    return items;
  }

  private block(parent: number, isFolded: boolean): string {
    const start = this.at;
    while (this.at < this.lines.length && (this.lines[this.at]!.text === '' || this.lines[this.at]!.indent > parent)) {
      this.at += 1;
    }
    const lines = this.lines.slice(start, this.at);
    const indent = lines.find(({ text }) => text !== '')?.indent ?? 0;
    const texts = lines.map(({ raw }) => raw.slice(indent).trimEnd());
    const text = texts.join('\n');
    // Lines that follow each other become one, and an empty line stays the end of a line.
    return (isFolded ? text.replace(/([^\n])\n(?=[^\n])/g, '$1 ').replace(/\n\n/g, '\n') : text).trimEnd();
  }

  private next(): Line | undefined {
    while (this.at < this.lines.length && isNothing(this.lines[this.at]!)) this.at += 1;
    return this.lines[this.at];
  }

  /** Goes on after everything that belongs to this line. */
  private skip(from: Line): void {
    this.at = this.lines.indexOf(from) + 1;
    for (let line = this.next(); line; line = this.next()) {
      if (line.indent <= from.indent && !line.text.startsWith('- ')) return;
      this.at += 1;
    }
  }
}

/** A `#` after a space begins a comment, but not inside quotation marks. */
function withoutComment(text: string): string {
  if (/^["'[]/.test(text)) return text;
  const at = text.startsWith('#') ? 0 : text.indexOf(' #');
  return (at < 0 ? text : text.slice(0, at)).trimEnd();
}

function readScalar(line: Line, text: string): string {
  return /^["']/.test(text) ? readQuoted(line, text) : readPlain(line, text);
}

function readPlain(line: Line, text: string): string {
  if (SPECIAL.test(text) || /: |:$/.test(text)) {
    throw new FrontMatterError(line.number, 'This text has to stand in quotation marks.');
  }
  return text;
}

function readQuoted(line: Line, text: string): string {
  const [value, rest] = takeQuoted(line, text);
  if (!/^\s*(#.*)?$/.test(rest)) throw new FrontMatterError(line.number, 'Something stands after the quotation marks.');
  return value;
}

/** The text in the quotation marks it begins with, and what comes after them. */
function takeQuoted(line: Line, text: string): [value: string, rest: string] {
  const mark = text[0]!;
  let value = '';
  for (let i = 1; i < text.length; i++) {
    const char = text[i]!;
    if (mark === '"' && char === '\\') {
      const escaped = { n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/' }[text[++i] ?? ''];
      if (escaped === undefined) throw new FrontMatterError(line.number, 'Only \\" \\\\ \\/ \\n and \\t can stand after a backslash.');
      value += escaped;
    } else if (char !== mark) {
      value += char;
    } else if (mark === "'" && text[i + 1] === "'") {
      value += "'";
      i += 1;
    } else {
      return [value, text.slice(i + 1)];
    }
  }
  throw new FrontMatterError(line.number, 'The quotation marks are not closed.');
}

function readList(line: Line, text: string): string[] {
  const items: string[] = [];
  let rest = text.slice(1).trimStart();
  while (!rest.startsWith(']')) {
    let item: string;
    if (/^["']/.test(rest)) {
      [item, rest] = takeQuoted(line, rest);
    } else {
      const end = rest.search(/[,\]]/);
      item = readPlain(line, end < 0 ? '' : rest.slice(0, end).trimEnd());
      rest = end < 0 ? '' : rest.slice(end);
    }
    rest = rest.trimStart();
    if (rest.startsWith(',')) rest = rest.slice(1).trimStart();
    else if (!rest.startsWith(']')) throw new FrontMatterError(line.number, 'This list has to end with "]" in the same line.');
    if (item === '' && !text.includes('""') && !text.includes("''")) {
      throw new FrontMatterError(line.number, 'This list has an empty place.');
    }
    items.push(item);
  }
  if (!/^\]\s*(#.*)?$/.test(rest)) throw new FrontMatterError(line.number, 'Something stands after the list.');
  return items;
}
