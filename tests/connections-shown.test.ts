import { expect, it } from 'vitest';
import { shownArgs } from '../src/server/connections/shown.js';

it('shows every value of a step, whole and in the order in which it goes out', () => {
  const args = { title: 'Offsite', content: 'x'.repeat(5_000), pages: 2, to: [{ id: 'a' }], none: null };
  expect(shownArgs(JSON.stringify(args))).toEqual([
    ['title', 'Offsite'],
    ['content', 'x'.repeat(5_000)],
    ['pages', '2'],
    ['to', '[\n  {\n    "id": "a"\n  }\n]'],
    ['none', 'null'],
  ]);
  expect(shownArgs('{}')).toEqual([]);
});

it('writes out what nobody can see, wherever it stands', () => {
  const args = { ['to\u200b']: 'a\u202eb\nc', deep: { 'x\u2063': 'y\u00a0' } };
  expect(shownArgs(JSON.stringify(args))).toEqual([
    ['to[U+200B]', 'a[U+202E]b\nc'],
    ['deep', '{\n  "x[U+2063]": "y[U+00A0]"\n}'],
  ]);
});
