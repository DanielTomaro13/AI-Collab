import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DiffRow } from '../src/shared/changes.js';
import {
  countLines,
  diffLines,
  diffText,
  digestOf,
  mergeLines,
  renewChange,
  rowsOf,
  splitLines,
} from '../src/server/changes/lines.js';
import type { RealFile } from '../src/server/changes/types.js';

const all = (before: string | null, after: string | null): DiffRow[] => rowsOf(before, after, 0, Infinity).rows;
const short = (rows: DiffRow[]): string[] =>
  rows.map((r) => (r.kind === 'skipped' ? `${r.line} ... ${r.count}` : `${r.line} ${{ same: ' ', added: '+', removed: '-' }[r.kind]}${r.text}`));
const lines = (from: number, to: number, name = 'line'): string =>
  Array.from({ length: to - from + 1 }, (_, i) => `${name} ${from + i}\n`).join('');

/** The same numbers in every run. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

/** The new text, made from the old one and the differences alone. */
function rebuild(before: string, after: string): string {
  const [a, b] = [splitLines(before), splitLines(after)];
  const result: string[] = [];
  let at = 0;
  for (const change of diffLines(a, b)) {
    expect(change.bStart - change.aStart).toBe(result.length - at);
    result.push(...a.slice(at, change.aStart), ...b.slice(change.bStart, change.bEnd));
    at = change.aEnd;
  }
  return [...result, ...a.slice(at)].join('');
}

/** Length of the longest common part, the slow and certain way. */
function commonLines(a: string[], b: string[]): number {
  let row = new Array<number>(b.length + 1).fill(0);
  for (const line of a) {
    const next = [0];
    b.forEach((other, j) => next.push(line === other ? row[j]! + 1 : Math.max(next[j]!, row[j + 1]!)));
    row = next;
  }
  return row[b.length]!;
}

describe('the differences between two texts', () => {
  it('are complete and as short as they can be', () => {
    const next = random(7);
    for (let round = 0; round < 400; round += 1) {
      const some = () => Array.from({ length: next(14) }, () => `${'abc'[next(3)]}\n`).join('') + (next(3) === 0 ? 'end' : '');
      const [before, after] = [some(), some()];
      expect(rebuild(before, after)).toBe(after);
      const { added, removed } = countLines(before, after);
      const [a, b] = [splitLines(before), splitLines(after)];
      expect(added + removed, JSON.stringify([before, after])).toBe(a.length + b.length - 2 * commonLines(a, b));
    }
  });

  it('are right and quick for long files, also when nearly everything is different', () => {
    const next = random(3);
    const old = Array.from({ length: 5000 }, (_, i) => (i % 5 === 0 ? '}\n' : `  const value${i} = ${next(1000)};\n`));
    const variants: Record<string, string[]> = {
      'a few places': old.flatMap((line, i) => (i % 700 === 3 ? ['new\n', line] : i % 900 === 5 ? [] : [line])),
      'every other line': old.map((line, i) => (i % 2 ? `${line.trimEnd()} // seen\n` : line)),
      'other line ends': old.map((line) => line.replace('\n', '\r\n')),
      'nothing in common': old.map((_, i) => `other ${i}\n`),
      'parts in another order': [...old.slice(2500), ...old.slice(0, 2500)],
      'the same few lines everywhere': old.map((_, i) => `${i % 7}\n`),
    };
    for (const [name, now] of Object.entries(variants)) {
      const [before, after] = [old.join(''), now.join('')];
      expect(rebuild(before, after) === after, name).toBe(true);
      const started = performance.now();
      rowsOf(before, after, 0, 400);
      // Takes some milliseconds; the limit only has to notice something that grows out of hand.
      expect(performance.now() - started, name).toBeLessThan(1500);
    }
    expect(countLines(old.join(''), variants['a few places']!.join(''))).toEqual({ added: 8, removed: 6 });
  });

  it('takes a file of the greatest size', () => {
    const before = 'a\n'.repeat(1_000_000);
    expect(countLines(before, `${before.slice(0, 900_000)}b\n${before.slice(900_002)}`)).toEqual({ added: 1, removed: 1 });
    expect(countLines(before, null)).toEqual({ added: 0, removed: 1_000_000 });
    expect(rowsOf(before, null, 999_600, 400)).toMatchObject({ next: null, rows: { length: 400 } });
  });
});

describe('the rows that are shown', () => {
  it('have line numbers, some lines around each change, and the number of those between', () => {
    const before = lines(1, 30);
    const after = before.replace('line 10\n', 'ten\nand a half\n').replace('line 25\n', '');
    expect(short(all(before, after))).toEqual([
      '1 ... 6', '7  line 7', '8  line 8', '9  line 9', '10 -line 10', '10 +ten', '11 +and a half',
      '12  line 11', '13  line 12', '14  line 13', '15 ... 8', '23  line 22', '24  line 23', '25  line 24', '25 -line 25',
      '26  line 26', '27  line 27', '28  line 28', '29 ... 2',
    ]);
    expect(all(before, before)).toEqual([]);
  });

  it('shows a single line instead of saying that one is left out', () => {
    const before = lines(1, 9);
    expect(short(all(before, before.replace('line 1\n', 'one\n').replace('line 9\n', 'nine\n')))).toEqual([
      '1 -line 1', '1 +one', '2  line 2', '3  line 3', '4  line 4', '5  line 5', '6  line 6', '7  line 7', '8  line 8', '9 -line 9', '9 +nine',
    ]);
  });

  it('shows new, deleted, emptied and empty files', () => {
    expect(short(all(null, 'a\nb'))).toEqual(['1 +a', '2 +b']);
    expect(short(all('a\nb\n', null))).toEqual(['1 -a', '2 -b']);
    expect(short(all('a\n', ''))).toEqual(['1 -a']);
    expect(all(null, '')).toEqual([]);
    expect(countLines(null, 'a\nb')).toEqual({ added: 2, removed: 0 });
  });

  it('come page by page and fit together', () => {
    const [before, after] = [lines(1, 900), lines(1, 900, 'new')];
    const pages: DiffRow[] = [];
    for (let from: number | null = 0; from !== null; ) {
      const page = rowsOf(before, after, from, 400);
      expect(page.rows.length).toBeLessThanOrEqual(400);
      pages.push(...page.rows);
      from = page.next;
    }
    expect(pages).toEqual(all(before, after));
    expect(pages).toHaveLength(1800);
    expect(rowsOf('a\n', 'b\n', 0, 2).next).toBeNull();
  });

  it('show old and new lines together when many lines each have a new version', () => {
    const page = rowsOf(lines(1, 3000), lines(1, 3000, 'new'), 0, 400).rows;
    expect(page.filter((row) => row.kind === 'removed')).toHaveLength(200);
    expect(short(page).slice(6, 10)).toEqual(['7 -line 7', '8 -line 8', '1 +new 1', '2 +new 2']);
    expect(short(page).slice(15, 18)).toEqual(['8 +new 8', '9 -line 9', '10 -line 10']);

    // What fits on a screen stays in one piece, and so does what has no version line by line.
    const kinds = (before: string, after: string) => all(before, after).map((row) => row.kind).join().replace(/(\w+)(,\1)+/g, '$1');
    expect(kinds(lines(1, 16), lines(1, 16, 'new'))).toBe('removed,added');
    expect(kinds(lines(1, 40), lines(1, 41, 'new'))).toBe('removed,added');
  });

  it('write out every character that cannot be seen, in unchanged lines too', () => {
    const codes = [
      0x00ad, 0x200b, 0x200e, 0x202e, 0x2066, 0xfeff, 0x2028, 0x2029, 0x85, 0x07, 0x7f, 0xa0, 0x2003, 0x202f, 0x3000, 0x2800,
      0x3164, 0x115f, 0xffa0, 0x034f, 0xfe0f, 0xe0041, 0xe0101, 0x180b, 0xe000, 0xf0000,
    ];
    for (const code of codes) {
      const char = String.fromCodePoint(code);
      const written = `[U+${code.toString(16).toUpperCase().padStart(4, '0')}]`;
      const rows = all(`x${char}y\nold\n`, `x${char}y\nnew${char}\n`);
      expect(rows[0]).toEqual({ kind: 'same', line: 1, text: `x${written}y`, hidden: true });
      expect(rows[2]).toEqual({ kind: 'added', line: 2, text: `new${written}`, hidden: true });
    }
    expect(all(null, 'a\tb \u00e4 \u4f60 \u{1f600}\r\n')).toEqual([{ kind: 'added', line: 1, text: 'a\tb \u00e4 \u4f60 \u{1f600}' }]);
    expect(all(null, 'a\rb\r\r\n')[0]).toMatchObject({ text: 'a[U+000D]b[U+000D]', hidden: true });
    expect(all(null, `a${'\u200b'.repeat(2)}`)[0]!.text).toBe('a[U+200B][U+200B]');
  });

  it('say so when only the end of a line is different', () => {
    expect(short(all('a\nb\n', 'a\r\nb\n'))).toEqual(['1 -a', '1 +a [Windows line end]', '2  b']);
    expect(short(all('a\r\n', 'a\n'))).toEqual(['1 -a [Windows line end]', '1 +a']);
    expect(short(all('a', 'a\nb\n'))).toEqual(['1 -a [no line end]', '1 +a', '2 +b']);
    expect(short(all('a\r\nb\r\n', 'a\r\nc\r\n'))).toEqual(['1  a', '2 -b', '2 +c']);
  });

  it('are written as text for a model with the characters as they are', () => {
    const before = lines(1, 8);
    expect(diffText(before, before.replace('line 2\n', 'x\u00a0y\n'))).toBe(
      ['     1 line 1', '-    2 line 2', '+    2 x\u00a0y', '     3 line 3', '     4 line 4', '     5 line 5', '(3 unchanged lines)'].join('\n'),
    );
    expect(diffText('a\n', 'a\n')).toBe('');
  });
});

it('names a version by its path and both texts', () => {
  expect(digestOf('a.js', null, 'x')).toBe(crypto.createHash('sha256').update('["a.js",null,"x"]').digest('hex'));
  const versions = [digestOf('a', 'x', ''), digestOf('a', 'x', null), digestOf('a', '', 'x'), digestOf('a', null, 'x'), digestOf('ax', '', null)];
  expect(new Set(versions).size).toBe(5);
});

describe('a waiting change when the file was changed on the Mac', () => {
  const real = (text: string): RealFile => ({
    found: 'text', text, mode: 0o644, stamp: { dev: 1n, ino: 1n, size: 1n, mtimeNs: 1n, ctimeNs: 1n },
  });
  const nothing: RealFile = { found: 'nothing' };
  const before = lines(1, 12);
  const after = before.replace('line 3\n', 'three\n');

  it('stays as it is, or goes when the file is already like that', () => {
    expect(renewChange({ before, after }, real(before))).toEqual({ result: 'same' });
    expect(renewChange({ before, after }, real(after))).toEqual({ result: 'done' });
    expect(renewChange({ before: null, after }, nothing)).toEqual({ result: 'same' });
    expect(renewChange({ before, after: null }, nothing)).toEqual({ result: 'done' });
    expect(renewChange({ before, after: null }, real(before))).toEqual({ result: 'same' });
    // The owner did the same and more.
    expect(renewChange({ before, after }, real(after.replace('line 9', 'nine')))).toEqual({ result: 'done' });
    // An empty file is a file.
    expect(renewChange({ before: null, after: '' }, nothing)).toEqual({ result: 'same' });
    expect(renewChange({ before: '', after: 'x' }, nothing)).toEqual({ result: 'clash', why: 'gone' });
  });

  it('is joined with changes in other places, line ends included', () => {
    const now = before.replace('line 9\n', 'nine\n');
    expect(renewChange({ before, after }, real(now))).toEqual({
      result: 'joined', before: now, after: now.replace('line 3\n', 'three\n'),
    });
    const windows = (text: string): string => text.replaceAll('\n', '\r\n');
    expect(renewChange({ before: windows(before), after: windows(after) }, real(windows(now)))).toEqual({
      result: 'joined', before: windows(now), after: windows(now.replace('line 3\n', 'three\n')),
    });
    expect(renewChange({ before: `${before}end`, after: `${after}end` }, real(`${before}end\nmore`))).toMatchObject({
      result: 'joined', after: `${after}end\nmore`,
    });
  });

  it('is never guessed when both changed the same place', () => {
    const clash = (now: RealFile, change: { before: string | null; after: string | null } = { before, after }) => renewChange(change, now);
    const same = { result: 'clash', why: 'same_lines' };
    expect(clash(real(before.replace('line 3\n', '3\n')))).toEqual(same);
    expect(clash(real(before.replace('line 4\n', '4\n')))).toEqual(same);
    expect(clash(real(before.replace('line 5\n', '5\n')))).toEqual(same);
    expect(clash(real(before.replace('line 6\n', '6\n')))).toMatchObject({ result: 'joined' });
    expect(clash(real(`${before}more\n`), { before, after: null })).toEqual(same);
    expect(clash(nothing)).toEqual({ result: 'clash', why: 'gone' });
    expect(clash(real('mine\n'), { before: null, after: 'x\n' })).toEqual({ result: 'clash', why: 'already_there' });
    expect(clash({ found: 'refused', why: 'secret_text' })).toEqual({ result: 'clash', why: 'secret_text' });
  });

  it('does not add twice what both added', () => {
    const next = random(5);
    let joined = 0;
    for (let round = 0; round < 500; round += 1) {
      // Blocks end alike, so the new one can be seen as beginning with the end of the one before.
      const blocks = Array.from({ length: 8 }, (_, i) => [`route ${i}\n`, `  run();\n`, '});\n', '\n']);
      const added = ['route new\n', '  run();\n', '});\n', '\n'];
      const at = next(9);
      const mine = [...blocks.slice(0, at), added, ...blocks.slice(at)].flat();
      const both = mine.flatMap((line) => (line.startsWith('route') && !line.includes('new') && next(4) === 0 ? ['route x\n', 'y\n'] : [line]));
      const result = mergeLines(blocks.flat(), mine, both);
      if (!result) continue;
      joined += 1;
      expect(result.join('')).toBe(both.join(''));
    }
    expect(joined).toBeGreaterThan(100);
  });

  it('gives the same result whichever side comes first', () => {
    const next = random(11);
    let joined = 0;
    for (let round = 0; round < 300; round += 1) {
      const base = Array.from({ length: 30 }, (_, i) => `${i}\n`);
      const side = () => {
        const copy = [...base];
        for (let n = 0; n < 2; n += 1) copy.splice(next(copy.length), next(3), ...Array.from({ length: next(3) }, () => `new ${next(9)}\n`));
        return copy;
      };
      const [mine, theirs] = [side(), side()];
      const both = mergeLines(base, mine, theirs);
      expect(mergeLines(base, theirs, mine)).toEqual(both);
      expect(mergeLines(base, mine, base)).toEqual(mine);
      expect(mergeLines(base, mine, mine)).toEqual(mine);
      if (!both) continue;
      joined += 1;
      // What one side added is there, and what one side removed is not.
      const count = (list: string[], line: string) => list.filter((other) => other === line).length;
      for (const line of new Set([...base, ...mine, ...theirs])) {
        const expected = count(mine, line) + count(theirs, line) - count(base, line);
        if (base.includes(line)) expect(count(both, line)).toBe(Math.max(expected, 0));
      }
    }
    expect(joined).toBeGreaterThan(50);
  });
});
