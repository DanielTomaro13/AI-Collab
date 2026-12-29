import { describe, expect, it } from 'vitest';
import { changeRulesFor, createBlockFilter, newMark, parseBlocks } from '../src/server/changes/blocks.js';
import { placeBlocks } from '../src/server/changes/place.js';
import type { Block, PlaceOptions } from '../src/server/changes/types.js';
import type { FileReason } from '../src/shared/changes.js';

const MARK = '@@k7f3q2';
const COPY = '/srv/state/copies-sandbox/p/r';

const parse = (text: string) => parseBlocks(text.replaceAll('MARK', MARK), { mark: MARK, copyDir: COPY });

function streamed(text: string, sizes: () => number): string {
  const filter = createBlockFilter(MARK);
  let shown = '';
  for (let at = 0; at < text.length; ) {
    const next = at + Math.max(1, sizes());
    shown += filter.push(text.slice(at, next));
    at = next;
  }
  return shown + filter.end();
}

/** Places blocks on files that are given as an object. Nothing is refused unless `problemOf` says so. */
function place(files: Record<string, string>, blocks: readonly Block[], o: Partial<PlaceOptions> = {}) {
  const result = placeBlocks(blocks, {
    read: (path) => (Object.hasOwn(files, path) ? { path, text: files[path]! } : null),
    problemOf: () => null,
    changedSince: () => false,
    ...o,
  });
  return {
    files: Object.fromEntries(result.files.map(({ path, after }) => [path, after])),
    about: Object.fromEntries(result.files.map(({ path, about }) => [path, about])),
    failed: result.failed.map(({ path, why }) => `${path}: ${why}`),
  };
}
const answer = (files: Record<string, string>, text: string, o?: Partial<PlaceOptions>) => place(files, parse(text).blocks, o);
const change = (path: string, old: string, text: string): Block => ({ kind: 'change', path, old, text, about: '' });

const FULL = `Tax is taken too early. I suggest this:

MARK ABOUT src/total.js: Takes the discount off before tax.
MARK CHANGE src/total.js
  return sum * TAX;
MARK TO
  const less = sum - code;
  return less * TAX;
MARK END
MARK NEW src/discount.js
export const TEN = 0.9;

MARK END
MARK DELETE old.html
`;

describe('blocks in an answer', () => {
  it('are taken out of the text, with what each one is about', () => {
    expect(parse(FULL)).toEqual({
      shown: 'Tax is taken too early. I suggest this:',
      blocks: [
        {
          kind: 'change',
          path: 'src/total.js',
          old: '  return sum * TAX;\n',
          text: '  const less = sum - code;\n  return less * TAX;\n',
          about: 'Takes the discount off before tax.',
        },
        { kind: 'new', path: 'src/discount.js', text: 'export const TEN = 0.9;\n\n', about: '' },
        { kind: 'delete', path: 'old.html', about: '' },
      ],
      tooMany: false,
      opens: [],
      broken: [],
    });
  });

  it('leave an answer without blocks exactly as it is', () => {
    for (const text of ['', 'Hello.\n\n', '\n\n```js\ncode\n```\n', '@@ -1,3 +1,4 @@\n@@other1 END\n', '```\n\n', '``` ``` `', '  ', '~~~']) {
      expect(parse(text)).toEqual({ shown: text, blocks: [], tooMany: false, opens: [], broken: [] });
    }
  });

  it('may be followed by the JSON block of a team answer, and keep paragraphs apart', () => {
    const notes = '```ai-collab-notes\n{"decisions":[]}\n```';
    expect(parse(`${FULL}\n${notes}`).shown).toBe(`Tax is taken too early. I suggest this:\n\n${notes}`);
    expect(parse(`${FULL}${notes}\n`).shown).toBe(`Tax is taken too early. I suggest this:\n\n${notes}`);
    expect(parse('First.\nMARK DELETE a.js\nSecond.').shown).toBe('First.\n\nSecond.');
    // The last block has no end here, but the team still needs what its author noted.
    const open = parse(`Text.\nMARK NEW a.js\ncode\n${notes}`);
    expect(open).toMatchObject({ shown: `Text.\n\n${notes}`, blocks: [], broken: [{ path: 'a.js', why: 'not_closed' }] });
  });

  it('take paths from inside the copy, in quotes and with a dot in front', () => {
    const paths = (lines: string) => parse(lines).blocks.map(({ path }) => path);
    expect(
      paths(`MARK DELETE ${COPY}/src/a.js\nMARK DELETE \`b.js\`\nMARK DELETE ./src//c d.js \nMARK DELETE: "e.js"\nmark\nMARK delete f.js`),
    ).toEqual(['src/a.js', 'b.js', 'src/c d.js', 'e.js', 'f.js']);
    // These lead out of the project. The path rules refuse them, so they stay as written.
    expect(paths(`MARK DELETE /etc/hosts\nMARK DELETE a/../../b\nMARK DELETE ${COPY}2/x`)).toEqual(['/etc/hosts', 'a/../../b', `${COPY}2/x`]);
    expect(parse('MARK DELETE\nMARK NEW\nx\nMARK END').broken).toEqual([{ path: '', why: 'bad_name' }]);
    // A folder is never taken for a file.
    expect(parse('MARK DELETE src/\nMARK NEW ./lib//\nx\nMARK END')).toMatchObject({
      blocks: [],
      broken: [{ path: 'src/', why: 'not_a_file' }, { path: 'lib/', why: 'not_a_file' }],
    });
  });

  it('say what they are about in one short line without the path of the copy', () => {
    const { blocks } = parse(
      `MARK ABOUT a.js: One.\nMARK DELETE a.js\nMARK ABOUT ${COPY}/b.js: Moves\u202E ${COPY}/b.js   away.\nMARK DELETE b.js\nMARK ABOUT c.js: ${'long '.repeat(200)}\nMARK DELETE c.js`,
    );
    expect(blocks.slice(0, 2).map(({ about }) => about)).toEqual(['One.', 'Moves b.js away.']);
    expect(blocks[2]!.about.length).toBeLessThanOrEqual(300);
  });

  it('can hold lines that look like blocks of another answer', () => {
    const inside = '@@zzzzzz CHANGE src/a.js\nold\n@@zzzzzz TO\nnew\n@@zzzzzz END\n@@k7f3q2x END\n@@k7f3q END\nMARKS\n';
    expect(parse(`MARK NEW form.md\n${inside}MARK END`).blocks).toEqual([
      { kind: 'new', path: 'form.md', text: inside.replace('MARKS', `${MARK}S`), about: '' },
    ]);
  });

  it('lose a code fence around the blocks, and around the text of a file that is not Markdown', () => {
    const block = 'MARK CHANGE a.js\nold\nMARK TO\nnew\nMARK END';
    const expected = { shown: 'Text.', blocks: [change('a.js', 'old\n', 'new\n')], broken: [] };
    expect(parse(`Text.\n\n\`\`\`\n${block}\n\`\`\`\n`)).toMatchObject(expected);
    expect(parse(`Text.\n~~~text\n\n${block}\n~~~`)).toMatchObject(expected);
    expect(parse('Text.\nMARK CHANGE a.js\n```js\nold\n```\nMARK TO\n```js\nnew\n```\nMARK END')).toMatchObject(expected);
    expect(parse('MARK NEW a.md\n```\nx\n```\nMARK END').blocks).toMatchObject([{ text: '```\nx\n```\n' }]);
    // The fence before the block ends an example that belongs to the text.
    const example = 'Text.\n```js\nx\n```';
    expect(parse(`${example}\n${block}\n${example}`).shown).toBe(`${example}\n\n${example}`);
  });

  it('fail with their whole file when one of them is not complete', () => {
    const broken = (text: string) => {
      const { blocks, broken: problems } = parse(text);
      return [blocks.map(({ path }) => path), problems.map(({ path, why }) => `${path}: ${why}`)];
    };
    expect(broken('MARK NEW a.js\ntext')).toEqual([[], ['a.js: not_closed']]);
    expect(broken('MARK CHANGE a.js\nold\nMARK END')).toEqual([[], ['a.js: not_closed']]);
    expect(broken('MARK CHANGE a.js\nold\nMARK TO\nnew\nMARK TO\nnew\nMARK END')).toEqual([[], ['a.js: not_closed']]);
    expect(broken('MARK CHANGE a.js\nold\nMARK TO\nnew\nMARK END b.js')).toEqual([[], ['a.js: not_closed']]);
    expect(broken('MARK CHANGE a.js\nold\nMARK TO a.js\nnew\nMARK END CHANGE')).toEqual([['a.js'], []]);
    expect(broken('MARK DELETE b.js\nMARK CHANGE a.js\no\nMARK TO\nn\nMARK END\nMARK CHANGE a.js\no')).toEqual([['b.js'], ['a.js: not_closed']]);
    expect(broken('MARK NEW a.js\ntext\nMARK NEW b.js\ntext\nMARK END')).toEqual([['b.js'], ['a.js: not_closed']]);
    expect(broken('MARK MOVE a.js -> b.js\nMARK DELETE c.js')).toEqual([['c.js'], ['a.js -> b.js: not_closed']]);
    expect(broken('MARK src/a.js\ntext\nMARK END')).toEqual([[], ['src/a.js: not_closed']]);
    expect(broken('MARK TO\nnew\nMARK END')).toEqual([[], [': not_closed']]);
  });

  it('are not taken from the text of another block', () => {
    // The text of `form.md` shows blocks with the mark of this answer, so only its last line ends it.
    const { blocks, broken, shown } = parse(
      'Text.\nMARK NEW form.md\nAn example:\nMARK CHANGE a.js\nold\nMARK TO\nnew\nMARK END\nMARK DELETE b.js\nmore\nMARK END\nEnd.',
    );
    expect(blocks).toEqual([]);
    expect(broken.map(({ path }) => path)).toEqual(['form.md', 'a.js', 'b.js']);
    expect(shown).toBe('Text.\n\nEnd.');
  });

  it('are not used at all when there are too many', () => {
    const many = (count: number) => parse(Array.from({ length: count }, (_, i) => `MARK DELETE ${i}.js`).join('\n'));
    expect(many(400)).toMatchObject({ tooMany: false, shown: '' });
    expect(many(400).blocks).toHaveLength(400);
    expect(many(401)).toEqual({ shown: '', blocks: [], tooMany: true, opens: [], broken: [] });
  });

  it('name each file once that an agent asks for', () => {
    expect(parse('MARK OPEN src/a.js\nMARK OPEN src/b.js 400-900\nMARK OPEN ./src/a.js')).toMatchObject({
      shown: '',
      opens: ['src/a.js', 'src/b.js 400-900'],
    });
  });

  it('name only as many files, and only as long, as anybody would ask for', () => {
    const { opens } = parse(Array.from({ length: 30_000 }, (_, i) => `MARK OPEN ${i}.js`).join('\n'));
    expect(opens).toHaveLength(400);
    const [long] = parse(`MARK OPEN a${' '.repeat(50_000)}b`).opens;
    expect(long!.length).toBeLessThan(2000);
  });
});

describe('an answer while it is written', () => {
  const text = `${FULL}\n\`\`\`ai-collab-notes\n{}\n\`\`\`\n`.replaceAll('MARK', MARK);

  it('never shows a part of a block, wherever the pieces end', () => {
    const { shown } = parse(text);
    for (let cut = 0; cut <= text.length; cut += 1) {
      const filter = createBlockFilter(MARK);
      const first = filter.push(text.slice(0, cut));
      expect(first).not.toMatch(/@@|ABOUT|less|discount|TEN/);
      expect(shown.startsWith(first.trimEnd())).toBe(true);
      expect((first + filter.push(text.slice(cut)) + filter.end()).trimEnd()).toBe(shown);
      // The answer was stopped here.
      expect(streamed(text.slice(0, cut), () => 7)).not.toMatch(/@@k|ABOUT|less|discount|TEN/);
    }
    for (const size of [1, 2, 3, 50]) expect(streamed(text, () => size).trimEnd()).toBe(shown);
  });

  it('shows everything else at once', () => {
    const filter = createBlockFilter(MARK);
    expect(filter.push('Hel')).toBe('Hel');
    expect(filter.push('lo @')).toBe('lo @');
    expect(filter.push('@k7f3q2 END\n@')).toBe('@k7f3q2 END\n');
    expect(filter.push('media')).toBe('@media');
    expect(filter.push('\n@@k7f3')).toBe('\n');
    expect(filter.push('q9')).toBe('@@k7f3q9');
    expect(filter.push('\n\n`')).toBe('\n');
    expect(filter.push('a`')).toBe('\n`a`');
    expect(filter.end()).toBe('');
  });
});

describe('placing blocks', () => {
  it('needs the old lines exactly once, as whole lines', () => {
    const files = { 'a.js': 'one\ntwo\ntwo\n  three\nfour five\n' };
    const why = (old: string) => place(files, [change('a.js', old, 'x\n')]).failed;
    expect(place(files, [change('a.js', 'one\ntwo\n', 'ONE\ntwo\n')])).toMatchObject({ files: { 'a.js': 'ONE\ntwo\ntwo\n  three\nfour five\n' }, failed: [] });
    expect(why('two\n')).toEqual(['a.js: old_text_twice']);
    for (const old of ['three\n', '  three \n', 'four\n', 'one\n\ntwo\n', 'ONE\n', '', '\n']) expect(why(old), old).toEqual(['a.js: old_text_missing']);
    // Overlapping places count too.
    expect(place({ 'a.js': 'x\nx\nx\n' }, [change('a.js', 'x\nx\n', 'y\n')]).failed).toEqual(['a.js: old_text_twice']);
  });

  it('puts text in as it is, whatever characters it has', () => {
    const odd = "$& $1 $` $' $$ \\n \\\\ \\u0041 %s <b> &amp; `${x}` \t 你好 😀 ";
    const result = place({ 'a.js': `a\n${odd}\nb\n` }, [change('a.js', `${odd}\n`, `${odd}${odd}\n$&\n`)]);
    expect(result.files['a.js']).toBe(`a\n${odd}${odd}\n$&\nb\n`);
  });

  it.each([
    ['CRLF', 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nB2\r\nc\r\n'],
    ['a mark at the start', '\uFEFFb\nc\n', '\uFEFFB\nB2\nc\n'],
    ['no line break at the end', 'a\nb', 'a\nB\nB2'],
    ['CRLF and no line break at the end', 'a\r\nb', 'a\r\nB\r\nB2'],
    ['one line without a line break', 'b', 'B\nB2'],
    ['mixed line ends', 'a\r\nb\nc\r\n', 'a\r\nB\nB2\nc\r\n'],
  ])('keeps the form of the old file: %s', (_name, before, after) => {
    expect(place({ f: before }, [change('f', 'b\n', 'B\nB2\n')]).files).toEqual({ f: after });
  });

  it('changes only the lines that are different, also at the end of a file', () => {
    const f = (before: string, old: string, text: string) => place({ f: before }, [change('f', old, text)]).files.f;
    expect(f('a\r\nb\nc\r\nd', 'a\nb\nc\n', 'a\nX\nc\n')).toBe('a\r\nX\nc\r\nd');
    expect(f('a\nb', 'b\n', 'b\nc\n')).toBe('a\nb\nc');
    expect(f('a\r\nb', 'b\n', 'b\nc\nd\n')).toBe('a\r\nb\r\nc\r\nd');
    expect(f('a\nb', 'b\n', '')).toBe('a\n');
    expect(f('a\nb', 'a\n', 'x\na\n')).toBe('x\na\nb');
    expect(f('a\nb', 'a\nb\n', 'b\n')).toBe('b');
    expect(f('a\n', 'a\n', '')).toBe('');
    expect(f('', '', 'a\n')).toBe('a\n');
    expect(f('\uFEFF', '\n', 'a\n')).toBe('\uFEFFa\n');
  });

  it('uses several blocks for one file from top to bottom, all of them or none', () => {
    const files = { 'a.js': 'a\nb\nc\n', 'b.js': 'x\n' };
    const text = 'MARK ABOUT a.js: One.\nMARK CHANGE a.js\na\nMARK TO\nb2\nMARK END\nMARK ABOUT a.js: Two.\nMARK CHANGE a.js\nb2\nb\nMARK TO\nB\nMARK END\n';
    expect(answer(files, text)).toEqual({ files: { 'a.js': 'B\nc\n' }, about: { 'a.js': 'One. Two.' }, failed: [] });
    const withBad = `${text}MARK CHANGE a.js\nnot there\nMARK TO\nx\nMARK END\nMARK CHANGE b.js\nx\nMARK TO\ny\nMARK END`;
    expect(answer(files, withBad)).toMatchObject({ files: { 'b.js': 'y\n' }, failed: ['a.js: old_text_missing'] });
  });

  it('makes, deletes, moves and rewrites files', () => {
    const files = { 'a.js': 'a\r\nb', 'b.js': 'b\n' };
    const text = 'MARK DELETE b.js\nMARK NEW lib/b.js\nb\nMARK END\nMARK DELETE a.js\nMARK NEW a.js\nx\ny\nMARK END\nMARK NEW empty\nMARK END';
    expect(answer(files, text).files).toEqual({ 'b.js': null, 'lib/b.js': 'b\n', 'a.js': 'x\r\ny\r\n', empty: '' });
    expect(answer(files, 'MARK NEW a.js\nx\nMARK END').failed).toEqual(['a.js: already_there']);
    expect(answer(files, 'MARK DELETE c.js\nMARK CHANGE d.js\na\nMARK TO\nb\nMARK END').failed).toEqual(['c.js: no_such_file', 'd.js: no_such_file']);
    expect(answer(files, 'MARK DELETE a.js\nMARK DELETE b.js', { changedSince: (path) => path === 'a.js' })).toMatchObject({
      files: { 'b.js': null },
      failed: ['a.js: other_change'],
    });
    // Nothing is left to show for these.
    expect(answer(files, 'MARK NEW n\nx\nMARK END\nMARK DELETE n\nMARK CHANGE b.js\nb\nMARK TO\nb\nMARK END')).toEqual({ files: {}, about: {}, failed: [] });
  });

  it('asks the path rules once per file and the text rules about the result', () => {
    const asked: string[] = [];
    const problemOf = (path: string, text: string | null): FileReason | null => {
      asked.push(`${path} ${text === null ? 'path' : JSON.stringify(text)}`);
      if (path === '.env') return 'secret_name';
      return text?.includes('key') ? 'secret_text' : null;
    };
    const text = 'MARK CHANGE a\na\nMARK TO\nkey\nMARK END\nMARK CHANGE a\nkey\nMARK TO\nb\nMARK END\nMARK NEW .env\nx\nMARK END\nMARK DELETE .env\nMARK NEW n\nkey\nMARK END';
    expect(answer({ a: 'a\n' }, text, { problemOf })).toMatchObject({ files: { a: 'b\n' }, failed: ['.env: secret_name', 'n: secret_text'] });
    expect(asked).toEqual(['a path', '.env path', 'n path', 'a "b\\n"', 'n "key\\n"']);
  });

  it('uses the name that the file really has', () => {
    const [composed, split] = ['é.txt', 'e\u0301.txt'];
    const read = (path: string) => (path.normalize('NFD') === split ? { path: split, text: 'a\n' } : null);
    expect(place({}, [change(composed, 'a\n', 'b\n'), change(split, 'b\n', 'c\n')], { read }).files).toEqual({ [split]: 'c\n' });
  });

  it('refuses new files that cannot be on the disk together', () => {
    const made = (...paths: string[]) =>
      place({ 'src/a.js': 'a\n', 'lib/x': 'x\n' }, paths.map((path) => ({ kind: 'new', path, text: 'x\n', about: '' }))).failed;
    expect(made('b.js', 'B.js')).toEqual(['B.js: same_name']);
    expect(made('src/a.js/b.js')).toEqual(['src/a.js/b.js: not_a_file']);
    expect(made('n', 'n/m')).toEqual(['n/m: not_a_file']);
    expect(made('n/m', 'n')).toEqual(['n: not_a_file']);
    expect(made('n/m', 'n/o', 'src/b.js')).toEqual([]);
  });
});

describe('the rules for agents', () => {
  it('show the form that the app reads', () => {
    const mark = newMark();
    expect(mark).toMatch(/^@@[a-z0-9]{6}$/);
    expect(newMark()).not.toBe(mark);
    for (const asText of [false, true]) {
      const { blocks, broken } = parseBlocks(changeRulesFor({ mark, changes: true, asText }), { mark, copyDir: COPY });
      expect(broken).toEqual([]);
      expect(blocks.map(({ kind, path }) => `${kind} ${path}`)).toEqual(['change src/total.js', 'new src/discount.js', 'delete old.html']);
      expect(blocks[0]!.about).not.toBe('');
    }
  });

  it('say only what this agent can do', () => {
    const rules = (changes: boolean, asText: boolean) => changeRulesFor({ mark: MARK, changes, asText });
    expect(rules(false, false)).toBe('');
    expect(rules(false, true)).toContain(`${MARK} OPEN`);
    expect(rules(false, true)).not.toMatch(/CHANGE|NEW|DELETE/);
    expect(rules(true, false)).toMatch(/temporary copy/);
    expect(rules(true, false)).not.toContain('OPEN');
    expect(rules(true, true)).toContain(`${MARK} OPEN`);
    expect(rules(true, true)).not.toMatch(/temporary copy/);
  });
});

/** Small and fast, and the same numbers in every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('random answers', () => {
  /** Every block that is complete in the text, found in another way than the app does it. */
  function said(text: string): Set<string> {
    const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
    const markLine = (line: string | undefined) => line !== undefined && (line.trim() === MARK || new RegExp(`^\\s*${MARK}\\s`).test(line));
    const words = (at: number) => (markLine(lines[at]) ? lines[at]!.trim().slice(MARK.length).trim() : null);
    const nextMark = (at: number) => {
      let next = at + 1;
      while (next < lines.length && !markLine(lines[next])) next += 1;
      return next;
    };
    const body = (from: number, to: number) => lines.slice(from + 1, to).map((line) => `${line}\n`).join('');
    const found = new Set<string>();
    const add = (kind: string, path: string, ...parts: string[]) => {
      found.add(JSON.stringify([kind, path, ...parts]));
      const inside = parts.map((part) => (part === '' ? '' : /^(```|~~~)[^`\n]*\n([^]*?)\1\n$/.exec(part)?.[2]));
      if (parts.length > 0 && !inside.includes(undefined)) found.add(JSON.stringify([kind, path, ...inside]));
    };
    lines.forEach((_, at) => {
      const [, verb = '', path = ''] = /^(\S+)\s*([^]*)$/.exec(words(at) ?? '') ?? [];
      const second = nextMark(at);
      const third = nextMark(second);
      if (verb === 'DELETE') add('delete', path);
      if (verb === 'NEW' && words(second) === 'END') add('new', path, body(at, second));
      if (verb === 'CHANGE' && words(second) === 'TO' && words(third) === 'END') {
        add('change', path, body(at, second), body(second, third));
      }
    });
    return found;
  }

  /** A text as lines. `ends`: also the last one has a line break. */
  interface Lines {
    lines: string[];
    ends: boolean;
  }
  const plain = (text: string): Lines => {
    const lines = text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').split('\n');
    const ends = lines.at(-1) === '';
    return { lines: ends ? lines.slice(0, -1) : lines, ends };
  };
  /** Replaces the only place where the old lines are, or returns null. */
  function slowly({ lines, ends }: Lines, old: string, next: string): Lines | null {
    if (lines.length === 0 && old.trim() === '') return plain(next);
    const wanted = plain(old).lines;
    const places = lines.flatMap((_, at) => (wanted.every((line, i) => lines[at + i] === line) ? [at] : []));
    if (places.length !== 1 || wanted.length === 0) return null;
    const added = plain(next).lines;
    const result = lines.toSpliced(places[0]!, wanted.length, ...added);
    if (ends || places[0]! + wanted.length < lines.length) return { lines: result, ends };
    // When only the end was taken away, the line before it keeps its line break.
    if (added.length < wanted.length && added.every((line, i) => line === wanted[i])) return { lines: result, ends: true };
    // An empty last line without a line break is the same as a line break at the end of the line before.
    return result.at(-1) === '' ? { lines: result.slice(0, -1), ends: true } : { lines: result, ends: false };
  }

  const files: Record<string, string> = {
    'a.js': 'file 1\nfile 2\nfile 3\nfile 2\nfile 4\n',
    'b.js': 'file 1\r\nfile 2\r\n\r\nfile 3',
    'c.js': '\uFEFFfile 4\nfile 4\n\nfile 5\n',
    'd/e.js': 'file 6',
  };

  function make(next: () => number, damaged: boolean): string {
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    let count = 0;
    const path = () => pick([...Object.keys(files), 'n.js', 'd/n.js']);
    const old = () => {
      const { lines } = plain(files[pick(Object.keys(files))]!);
      const from = Math.floor(next() * lines.length);
      return lines.slice(from, from + 1 + Math.floor(next() * 3));
    };
    const fresh = () => Array.from({ length: Math.floor(next() * 4) }, () => pick([`new ${(count += 1)}`, `new ${(count += 1)}`, '', 'file 2', '@@zzzzzz END', '```']));
    const piece = (): string[] => {
      const file = path();
      switch (Math.floor(next() * 7)) {
        case 0:
          return [pick(['prose', '', '```', '```js', `about ${MARK} END`, '~~~'])];
        case 1:
          return [`${MARK} DELETE ${file}`];
        case 2:
          return [`${MARK} NEW ${file}`, ...fresh(), `${MARK} END`];
        case 3:
          return [`${MARK} ABOUT ${file}: words`];
        default:
          return [`${MARK} CHANGE ${file}`, ...old(), `${MARK} TO`, ...fresh(), `${MARK} END`];
      }
    };
    const lines = Array.from({ length: 1 + Math.floor(next() * 6) }, piece).flat();
    for (let i = damaged ? 1 + Math.floor(next() * 4) : 0; i > 0; i -= 1) {
      const at = Math.floor(next() * (lines.length + 1));
      switch (Math.floor(next() * 6)) {
        case 0:
          lines.splice(at, 1);
          break;
        case 1:
          lines.splice(at, 0, lines[Math.floor(next() * lines.length)] ?? '');
          break;
        case 2:
          lines.splice(at, 0, pick([`${MARK} END`, `${MARK} TO`, MARK, `${MARK} NEW n.js`, `  ${MARK} END `, `${MARK} CHANGE`, `${MARK} \u0000`, `${MARK} END x`, `${MARK} MOVE a b`]));
          break;
        case 3:
          if (lines[at] !== undefined) lines[at] = `${lines[at]}\r`;
          break;
        case 4:
          if (lines[at] !== undefined) lines[at] = lines[at]!.slice(Math.floor(next() * 9));
          break;
        default:
          lines.splice(at);
      }
    }
    const text = lines.join('\n');
    return damaged && next() < 0.3 ? text.slice(0, Math.floor(next() * text.length)) : text;
  }

  function check(text: string, next: () => number): { placed: number } {
    const parsed = parseBlocks(text, { mark: MARK, copyDir: COPY });
    const filtered = streamed(text, () => Math.floor(next() * 12));
    if (parsed.shown.trimEnd() !== filtered.trimEnd()) throw new Error(`shown ${JSON.stringify([parsed.shown, filtered])}`);
    if (parsed.shown.split('\n').some((line) => new RegExp(`^\\s*${MARK}(\\s|$)`).test(line))) throw new Error('a line of a block was shown');

    const all = said(text);
    for (const block of parsed.blocks) {
      const key = block.kind === 'delete' ? [] : block.kind === 'new' ? [block.text] : [block.old, block.text];
      if (!all.has(JSON.stringify([block.kind, block.path, ...key]))) throw new Error(`not said: ${JSON.stringify(block)}`);
      if (parsed.broken.some(({ path }) => path === block.path)) throw new Error('a block of a file with a broken one');
    }

    const read = (path: string) => (Object.hasOwn(files, path) ? { path, text: files[path]! } : null);
    const placed = placeBlocks(parsed.blocks, { read, problemOf: () => null, changedSince: () => false });
    for (const { path, before, after } of placed.files) {
      let now: Lines | null = before === null ? null : plain(before);
      for (const block of parsed.blocks.filter((b) => b.path === path)) {
        if (block.kind === 'delete') {
          if (now === null) throw new Error('deleted twice');
          now = null;
        } else if (block.kind === 'new') {
          if (now !== null) throw new Error('written over a file');
          now = plain(block.text);
        } else {
          now = now && slowly(now, block.old, block.text);
          if (now === null) throw new Error('a change without its place');
        }
      }
      if (JSON.stringify(after === null ? null : plain(after)) !== JSON.stringify(now)) {
        throw new Error(`placed ${JSON.stringify([path, after, now])}`);
      }
    }
    if (placed.failed.some(({ path }) => placed.files.some((file) => file.path === path))) throw new Error('half a file');
    return { placed: placed.files.length };
  }

  function run(count: number, seed: number, text: (next: () => number) => string): number {
    const next = random(seed);
    let placed = 0;
    for (let i = 0; i < count; i += 1) {
      const made = text(next);
      try {
        placed += check(made, next).placed;
      } catch (err) {
        throw new Error(`${(err as Error).message}\nin case ${i}: ${JSON.stringify(made)}`, { cause: err });
      }
    }
    return placed;
  }

  it('are only used as far as they say it themselves', () => {
    expect(run(10_000, 1, (next) => make(next, false))).toBeGreaterThan(2_000);
    expect(run(20_000, 2, (next) => make(next, true))).toBeGreaterThan(1_000);
  }, 60_000);

  it('can be any text at all', () => {
    const parts = [MARK, '@@', ' ', '\n', '\n', '\r\n', 'CHANGE a.js', 'NEW n.js', 'DELETE a.js', 'TO', 'END', 'file 1', '```', '~~~', '\u0000', '\u2028', '😀', '\ud800', '\uFEFF', '\t', 'OPEN x', 'ABOUT a.js: b'];
    run(10_000, 3, (next) => Array.from({ length: Math.floor(next() * 40) }, () => parts[Math.floor(next() * parts.length)]!).join(''));
  }, 60_000);

  it('can be long', () => {
    const line = `${'x'.repeat(2_000_000)}\n`;
    const text = `${MARK} NEW a.txt\n${line}${'\n'.repeat(500_000)}${MARK} END`;
    expect(streamed(text, () => 40)).toBe('');
    expect(parse(text).blocks).toHaveLength(1);
    const blank = '\n'.repeat(1_000_000);
    expect(place({ f: blank }, [change('f', `x\n${'\n'.repeat(500_000)}`, 'y\n')]).failed).toEqual(['f: old_text_missing']);
    expect(place({ f: blank }, [change('f', `${'\n'.repeat(500_000)}x\n`, 'y\n')]).failed).toEqual(['f: old_text_missing']);
  });
});
