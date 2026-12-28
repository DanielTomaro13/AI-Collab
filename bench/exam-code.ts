import vm from 'node:vm';
import type { Rng } from './rng.js';

/** Runs one generated snippet and returns the single line it prints. */
export function runSnippet(source: string): string {
  const lines: string[] = [];
  const console = { log: (...args: unknown[]) => lines.push(args.map(String).join(' ')) };
  vm.runInNewContext(source, { console }, { timeout: 1000 });
  if (lines.length !== 1) throw new Error(`Snippet printed ${lines.length} lines, expected 1.`);
  return lines[0]!;
}

type SnippetBuilder = (rng: Rng) => string;

const EASY: SnippetBuilder[] = [
  (rng) => `let total = ${rng.int(2, 9)};
for (let i = 1; i <= ${rng.int(5, 7)}; i++) {
  if (i % 2 === 0) total += i * ${rng.int(2, 5)};
  else total -= i;
}
console.log(total);`,
  (rng) => `const values = [${Array.from({ length: 6 }, () => rng.int(1, 20)).join(', ')}];
const kept = values.filter((v) => v > ${rng.int(6, 11)}).map((v) => v * 2);
console.log(kept.length + kept.reduce((sum, v) => sum + v, 0));`,
];

const MEDIUM: SnippetBuilder[] = [
  (rng) => `const letters = '${rng.letters(12)}'.split('');
let shift = ${rng.int(2, 5)};
for (let i = 0; i < 6; i++) {
  const taken = letters.splice(shift, 1)[0];
  letters.unshift(taken);
  shift = (shift * 2 + i) % letters.length;
}
console.log(letters.join(''));`,
  (rng) => `const stack = [];
let n = ${rng.int(40, 99)};
for (let step = 0; step < 9; step++) {
  if (n % 3 === 0) stack.push(n / 3);
  else if (stack.length > 0 && n % 3 === 1) n += stack.pop();
  else stack.push(n % 10);
  n = (n * ${rng.int(3, 7)} + ${rng.int(2, 9)}) % 101;
}
console.log(stack.join('') + ':' + n);`,
];

const HARD: SnippetBuilder[] = [
  (rng) => `let x = ${rng.int(1000, 9000)};
const cells = [${Array.from({ length: 9 }, () => rng.int(0, 9)).join(', ')}];
for (let i = 0; i < 130; i++) {
  x = (x * ${rng.pick([37, 41, 53, 59])} + ${rng.int(50, 99)}) % ${rng.pick([4099, 5003, 6007])};
  const j = x % 9;
  const k = (x >> 4) % 9;
  [cells[j], cells[k]] = [cells[k], cells[j]];
  if (cells[0] > cells[8]) cells[i % 9] = (cells[i % 9] + x) % 10;
}
console.log(cells.join('') + ':' + x);`,
  (rng) => `const grid = ['${rng.letters(8, 'abcd')}', '${rng.letters(8, 'abcd')}', '${rng.letters(8, 'abcd')}'].map((row) => row.split(''));
let row = 0, col = 0, score = 0;
const path = [];
for (let i = 1; i <= 110; i++) {
  const cell = grid[row][col];
  const code = cell.charCodeAt(0) - 96;
  score = (score * ${rng.int(3, 6)} + code * i) % ${rng.pick([211, 223, 227])};
  grid[row][col] = String.fromCharCode(97 + ((code + i) % 4));
  row = (row + code) % 3;
  col = (col + score) % 8;
  if (i % 11 === 0) path.push(cell + score);
}
console.log(path.join('-'));`,
];

export function generateSnippet(rng: Rng, level: 1 | 2 | 3): { source: string; output: string } {
  const source = rng.pick(level === 1 ? EASY : level === 2 ? MEDIUM : HARD)(rng);
  return { source, output: runSnippet(source) };
}
