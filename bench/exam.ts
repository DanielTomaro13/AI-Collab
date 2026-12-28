import { generateSnippet } from './exam-code.js';
import type { AnswerKey } from './grade.js';
import { describeClue, generateGrid, type GridCategory, type GridPuzzle } from './logic-grid.js';
import { Rng } from './rng.js';

export const EXAM_CATEGORIES = [
  'arithmetic',
  'dates',
  'letters',
  'tracking',
  'logic',
  'code',
  'units',
  'constraints',
] as const;
export type ExamCategory = (typeof EXAM_CATEGORIES)[number];
export type ExamLevel = 1 | 2 | 3;

export interface ExamQuestion {
  id: string;
  category: ExamCategory;
  level: ExamLevel;
  /** The complete text sent to the app. */
  prompt: string;
  key: AnswerKey;
  /** Present for logic questions so tests can re-check uniqueness independently. */
  puzzle?: GridPuzzle;
}

interface Draft {
  body: string;
  key: AnswerKey;
  /** Shown inside the angle brackets of the answer line. */
  form: string;
  puzzle?: GridPuzzle;
}

// -----------------------------------------------------------------------------
// Arithmetic
// -----------------------------------------------------------------------------

export function reverseDigits(n: bigint): bigint {
  return BigInt(n.toString().split('').reverse().join(''));
}

function arithmetic(rng: Rng, level: ExamLevel): Draft {
  const integer = (body: string, value: bigint | number): Draft => ({
    body,
    key: { kind: 'integer', value: value.toString() },
    form: 'whole number, digits only',
  });
  if (level === 1) {
    const [a, b, c, d] = [rng.int(12, 60), rng.int(3, 9), rng.int(10, 99), rng.int(10, 35)];
    return integer(
      `Start with ${a}. Multiply by ${b}. Add ${c}. Subtract ${d}. What is the result?`,
      a * b + c - d,
    );
  }
  if (level === 2) {
    const [a, b, c, d, e] = [rng.int(112, 989), rng.int(23, 97), rng.int(1200, 9800), rng.int(6, 19), rng.int(13, 79)];
    const quotient = Math.floor((a * b + c) / d);
    const digitSum = quotient.toString().split('').reduce((sum, digit) => sum + Number(digit), 0);
    return integer(
      `Multiply ${a} by ${b}. Add ${c}. Divide by ${d} and keep only the whole-number part of the result; call this Q. ` +
        `Multiply the sum of the digits of Q by ${e}. Add Q. What is the result?`,
      quotient + digitSum * e,
    );
  }
  const longNumber = (): bigint => BigInt(rng.int(10_000_000, 99_999_999)) * 100_000_000n + BigInt(rng.int(10_000_001, 99_999_999));
  const a = longNumber();
  const b = longNumber();
  const c = BigInt(rng.int(1_000_003, 9_999_991));
  const m = BigInt(rng.pick([7907, 7919, 8191, 8513, 8779, 9001, 9127, 9343, 9511, 9743, 9871, 9973]));
  const factor = BigInt(rng.int(13, 98));
  const reversed = reverseDigits(a * b);
  const remainder = (reversed + c) % m;
  return integer(
    `Let P be the exact product ${a} × ${b}. Write the digits of P in reverse order to get R (drop any leading zeros). ` +
      `Add ${c} to R and find the remainder when that sum is divided by ${m}. Multiply the remainder by ${factor}. What is the result?`,
    remainder * factor,
  );
}

// -----------------------------------------------------------------------------
// Dates (proleptic Gregorian, UTC, so no daylight-saving effects)
// -----------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Counts Monday to Friday only; the start date itself is not counted. */
export function addWorkingDays(date: Date, count: number): Date {
  let current = date;
  for (let left = count; left > 0; ) {
    current = addDays(current, 1);
    if (current.getUTCDay() !== 0 && current.getUTCDay() !== 6) left -= 1;
  }
  return current;
}

export function nextWeekday(date: Date, weekday: number): Date {
  let current = addDays(date, 1);
  while (current.getUTCDay() !== weekday) current = addDays(current, 1);
  return current;
}

/** Keeps the day of the month, or uses the last day of a shorter target month. */
export function subtractMonths(date: Date, months: number): Date {
  const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return addDays(first, Math.min(date.getUTCDate(), lastDay) - 1);
}

function dates(rng: Rng, level: ExamLevel): Draft {
  const start = new Date(Date.UTC(rng.int(2021, 2032), rng.int(0, 11), rng.int(1, 28)));
  const answer = (body: string, value: Date): Draft => ({
    body: `${body} Use the ordinary (Gregorian) calendar.`,
    key: { kind: 'date', value: formatDate(value) },
    form: 'date as YYYY-MM-DD',
  });
  if (level === 1) {
    const days = rng.int(20, 75);
    return answer(`What date is ${days} days after ${formatDate(start)}?`, addDays(start, days));
  }
  if (level === 2) {
    const count = rng.int(24, 58);
    return answer(
      `Start on ${formatDate(start)} and count forward ${count} working days. Working days are Monday to Friday; ` +
        `ignore public holidays, and do not count the start date itself. Which date do you land on?`,
      addWorkingDays(start, count),
    );
  }
  let current = start;
  const lines: string[] = [];
  for (let round = 0; round < 5; round++) {
    const [days, weekday, months, working] = [rng.int(310, 1980), rng.int(0, 6), rng.int(5, 31), rng.int(37, 188)];
    current = addWorkingDays(subtractMonths(nextWeekday(addDays(current, days), weekday), months), working);
    lines.push(
      `Go forward ${days} days.`,
      `Move to the first ${WEEKDAYS[weekday]} strictly after that date.`,
      `Go back ${months} calendar months, keeping the day of the month (if the month is too short, use its last day).`,
      `Count forward ${working} working days (Monday to Friday, no holidays, not counting the date you start from).`,
    );
  }
  return answer(
    `Start on ${formatDate(start)}.\n${lines.map((line, i) => `${i + 1}. ${line}`).join('\n')}\nWhich date do you end on?`,
    current,
  );
}

// -----------------------------------------------------------------------------
// Letters and positions
// -----------------------------------------------------------------------------

const WORDS = [
  'anchor', 'apple', 'basket', 'beacon', 'bottle', 'branch', 'bridge', 'butter', 'button', 'cable',
  'camera', 'candle', 'carpet', 'castle', 'cedar', 'chapel', 'cherry', 'circle', 'clover', 'copper',
  'cotton', 'cradle', 'desert', 'dragon', 'drawer', 'eagle', 'ember', 'engine', 'feather', 'fiddle',
  'flower', 'forest', 'garden', 'ginger', 'glove', 'granite', 'hammer', 'harbour', 'hazel', 'helmet',
  'hollow', 'island', 'jacket', 'jungle', 'kettle', 'ladder', 'lantern', 'lemon', 'lizard', 'magnet',
  'maple', 'marble', 'meadow', 'mirror', 'mitten', 'monkey', 'needle', 'nickel', 'orange', 'orchard',
  'oyster', 'paddle', 'paper', 'parrot', 'pebble', 'pencil', 'pepper', 'pillow', 'planet', 'pocket',
  'puzzle', 'quarry', 'rabbit', 'ribbon', 'river', 'rocket', 'saddle', 'salmon', 'scarlet', 'shadow',
  'silver', 'spider', 'spring', 'stable', 'stone', 'summer', 'temple', 'thunder', 'timber', 'tunnel',
  'turtle', 'valley', 'velvet', 'violin', 'wagon', 'walnut', 'willow', 'window', 'winter', 'yellow',
] as const;

export function everyNth(text: string, start: number, step: number): string {
  let out = '';
  for (let position = start; position <= text.length; position += step) out += text[position - 1];
  return out;
}

function letters(rng: Rng, level: ExamLevel): Draft {
  if (level === 1) {
    const text = rng.sample(WORDS, 7).join(' ');
    const letter = rng.pick([...new Set(text.replace(/ /g, ''))]);
    return {
      body: `How many times does the letter "${letter}" appear in this text?\n\n${text}`,
      key: { kind: 'integer', value: String([...text].filter((c) => c === letter).length) },
      form: 'whole number, digits only',
    };
  }
  if (level === 2) {
    const text = rng.letters(48, 'ABCDEFGH');
    const letter = rng.pick([...'ABCDEFGH'].filter((c) => text.split(c).length - 1 >= 4));
    const positions = [...text].flatMap((c, i) => (c === letter ? [i + 1] : []));
    return {
      body:
        `Number the letters in the string below from left to right, starting at 1. ` +
        `At which position is the 4th "${letter}"?\n\n${text}`,
      key: { kind: 'integer', value: String(positions[3]) },
      form: 'whole number, digits only',
    };
  }
  const text = rng.letters(640);
  const [start, step] = [rng.int(3, 9), rng.pick([6, 7, 8])];
  const value = [...everyNth(text, start, step)].reverse().filter((c) => !'AEIOU'.includes(c)).join('');
  return {
    body:
      `Number the letters in the string below from left to right, starting at 1. Take the letters at positions ` +
      `${start}, ${start + step}, ${start + 2 * step} and so on, every ${step} positions, until the string ends. ` +
      `Write them in reverse order, then delete every A, E, I, O and U. What is left?\n\n${text}`,
    key: { kind: 'text', value },
    form: 'the remaining letters, no spaces',
  };
}

// -----------------------------------------------------------------------------
// State tracking
// -----------------------------------------------------------------------------

const PEOPLE = [
  'Ana', 'Ben', 'Cleo', 'Dev', 'Eva', 'Finn', 'Gia', 'Hugo', 'Iris', 'Jon', 'Kai', 'Lena', 'Mia', 'Nils',
  'Olga', 'Pia', 'Raj', 'Sara',
] as const;

export type QueueMove =
  | { type: 'swap'; a: number; b: number }
  | { type: 'to_front' | 'to_back'; name: string }
  | { type: 'reverse'; from: number; to: number }
  | { type: 'rotate'; count: number };

export function applyMove(queue: readonly string[], move: QueueMove): string[] {
  const next = [...queue];
  switch (move.type) {
    case 'swap':
      [next[move.a], next[move.b]] = [next[move.b]!, next[move.a]!];
      return next;
    case 'to_front':
      return [move.name, ...next.filter((name) => name !== move.name)];
    case 'to_back':
      return [...next.filter((name) => name !== move.name), move.name];
    case 'reverse':
      return [
        ...next.slice(0, move.from),
        ...next.slice(move.from, move.to + 1).reverse(),
        ...next.slice(move.to + 1),
      ];
    case 'rotate':
      return [...next.slice(move.count), ...next.slice(0, move.count)];
  }
}

function describeMove(move: QueueMove): string {
  switch (move.type) {
    case 'swap':
      return `The people in places ${move.a + 1} and ${move.b + 1} swap.`;
    case 'to_front':
      return `${move.name} moves to the front.`;
    case 'to_back':
      return `${move.name} moves to the back.`;
    case 'reverse':
      return `Places ${move.from + 1} to ${move.to + 1} reverse their order.`;
    case 'rotate':
      return move.count === 1
        ? 'The person at the front goes to the back.'
        : `The first ${move.count} people go to the back, keeping their order.`;
  }
}

function randomMove(rng: Rng, queue: readonly string[], types: readonly QueueMove['type'][]): QueueMove {
  const size = queue.length;
  const type = rng.pick(types);
  switch (type) {
    case 'swap': {
      const [a, b] = rng.sample(queue.map((_, i) => i), 2) as [number, number];
      return { type, a: Math.min(a, b), b: Math.max(a, b) };
    }
    case 'to_front':
      return { type, name: rng.pick(queue.slice(1)) };
    case 'to_back':
      return { type, name: rng.pick(queue.slice(0, -1)) };
    case 'reverse': {
      const from = rng.int(0, size - 4);
      return { type, from, to: rng.int(from + 2, size - 1) };
    }
    case 'rotate':
      return { type, count: rng.int(1, Math.min(3, size - 2)) };
  }
}

function tracking(rng: Rng, level: ExamLevel): Draft {
  const setups = {
    1: { size: 4, steps: 5, types: ['swap', 'to_front'] },
    2: { size: 7, steps: 11, types: ['swap', 'to_front', 'to_back', 'rotate'] },
    3: { size: 18, steps: 110, types: ['swap', 'swap', 'to_front', 'to_back', 'reverse', 'reverse', 'rotate'] },
  } satisfies Record<ExamLevel, { size: number; steps: number; types: QueueMove['type'][] }>;
  const { size, steps, types } = setups[level];
  const start = rng.sample(PEOPLE, size);
  let queue: string[] = start;
  const lines: string[] = [];
  for (let step = 1; step <= steps; step++) {
    const move = randomMove(rng, queue, types);
    queue = applyMove(queue, move);
    lines.push(`${step}. ${describeMove(move)}`);
  }
  return {
    body:
      `${size} people stand in a queue. From front to back: ${start.join(', ')}.\n` +
      `These things happen in order:\n${lines.join('\n')}\n` +
      `What is the order of the queue now, from front to back?`,
    key: { kind: 'list', value: queue.join(',') },
    form: 'all names, front to back, separated by commas',
  };
}

// -----------------------------------------------------------------------------
// Logic grids
// -----------------------------------------------------------------------------

function logic(rng: Rng, level: ExamLevel): Draft {
  const size = level === 1 ? 3 : level === 2 ? 4 : 5;
  const categories: GridCategory[] = [
    { label: 'person', values: rng.sample(PEOPLE, size).sort() },
    { label: 'pet', values: rng.sample(['cat', 'dog', 'fox', 'hen', 'newt', 'owl', 'pony'], size).sort() },
  ];
  if (level > 1) {
    categories.push({
      label: 'drink',
      values: rng.sample(['cider', 'cocoa', 'coffee', 'juice', 'milk', 'tea', 'water'], size).sort(),
    });
  }
  if (level > 2) {
    categories.push({
      label: 'hat',
      values: rng.sample(['black', 'blue', 'green', 'grey', 'pink', 'red', 'white'], size).sort(),
    });
  }
  const puzzle = generateGrid(
    rng,
    categories,
    level === 1
      ? ['same', 'different', 'at_seat', 'left_of']
      : level === 2
        ? ['same', 'different', 'not_at_seat', 'left_of', 'next_to']
        : ['different', 'not_at_seat', 'left_of', 'next_to'],
  );
  const target = rng.int(1, categories.length - 1);
  const bySeat = Array.from({ length: size }, (_, seat) => {
    const value = puzzle.solution[target]!.indexOf(seat);
    return categories[target]!.values[value]!;
  });
  const titles: Record<string, string> = { person: 'People', pet: 'Pets', drink: 'Drinks', hat: 'Hats' };
  const sets = categories.map((c) => `${titles[c.label]}: ${c.values.join(', ')}.`).join('\n');
  const belongings = { 1: 'pet', 2: 'pet and a different drink', 3: 'pet, a different drink and a hat of a different colour' };
  return {
    body:
      `${size} people sit in a row, in seats 1 to ${size} from left to right. Each has a different ` +
      `${belongings[level]}.\n${sets}\n\nClues:\n` +
      `${puzzle.clues.map((clue) => `- ${describeClue(puzzle, clue)}`).join('\n')}\n\n` +
      `Exactly one arrangement fits. List the ${categories[target]!.label}s from seat 1 to seat ${size}.`,
    key: { kind: 'list', value: bySeat.join(',') },
    form: `the ${categories[target]!.label}s from seat 1 to seat ${size}, separated by commas`,
    puzzle,
  };
}

// -----------------------------------------------------------------------------
// Code output
// -----------------------------------------------------------------------------

function code(rng: Rng, level: ExamLevel): Draft {
  const { source, output } = generateSnippet(rng, level);
  return {
    body: `What does this JavaScript program print?\n\n\`\`\`js\n${source}\n\`\`\``,
    key: { kind: 'text', value: output },
    form: 'the exact printed text',
  };
}

// -----------------------------------------------------------------------------
// Unit chains
// -----------------------------------------------------------------------------

function gcd(a: bigint, b: bigint): bigint {
  return b === 0n ? a : gcd(b, a % b);
}

export function reducedFraction(top: bigint, bottom: bigint): string {
  const divisor = gcd(top, bottom);
  const [n, d] = [top / divisor, bottom / divisor];
  return d === 1n ? n.toString() : `${n}/${d}`;
}

const MADE_UP_UNITS = [
  'zorbs', 'plims', 'daxes', 'quills', 'wugs', 'fleps', 'tomas', 'brins', 'kivs', 'norps', 'gludes', 'yoms', 'tevs', 'pashes',
] as const;

function units(rng: Rng, level: ExamLevel): Draft {
  if (level === 1) {
    const [crates, boxes, tins, grams] = [rng.int(3, 9), rng.int(4, 9), rng.int(6, 15), rng.int(3, 18) * 50];
    return {
      body:
        `A crate holds ${boxes} boxes, a box holds ${tins} tins, and a tin weighs ${grams} grams. ` +
        `How many grams do the tins in ${crates} crates weigh in total?`,
      key: { kind: 'integer', value: String(crates * boxes * tins * grams) },
      form: 'whole number, digits only',
    };
  }
  const steps = level === 2 ? 4 : 12;
  const names = rng.sample(MADE_UP_UNITS, steps + 1);
  let top = BigInt(rng.int(level === 2 ? 12 : 101, level === 2 ? 60 : 499));
  let bottom = 1n;
  const amount = top;
  const facts: string[] = [];
  for (let i = 0; i < steps; i++) {
    const from = BigInt(rng.int(3, level === 2 ? 9 : 997));
    const to = from + BigInt(rng.pick([-1, 1]) * rng.int(1, Number(from) - 2));
    facts.push(`${from} ${names[i]} are worth ${to} ${names[i + 1]}.`);
    top *= to;
    bottom *= from;
  }
  return {
    body:
      `These units are made up.\n${rng.shuffle(facts).join('\n')}\n` +
      `How many ${names[steps]} are ${amount} ${names[0]} worth? Give an exact fraction in lowest terms, or a whole number if it is one.`,
    key: { kind: 'fraction', value: reducedFraction(top, bottom) },
    form: 'fraction in lowest terms, such as 17/6',
  };
}

// -----------------------------------------------------------------------------
// Constraint following
// -----------------------------------------------------------------------------

export interface WordRule {
  text: string;
  test: (word: string) => boolean;
}

function vowels(word: string): number {
  return [...word].filter((c) => 'aeiou'.includes(c)).length;
}

const WORD_RULES: readonly ((rng: Rng) => WordRule)[] = [
  (rng) => {
    const letter = rng.pick([...'aeirtln']);
    return { text: `it does not contain the letter "${letter}"`, test: (w) => !w.includes(letter) };
  },
  () => ({ text: 'it has an even number of letters', test: (w) => w.length % 2 === 0 }),
  () => ({ text: 'it has a double letter (the same letter twice in a row)', test: (w) => /(.)\1/.test(w) }),
  (rng) => {
    const letter = rng.pick([...'ghjklm']);
    return {
      text: `its first letter comes after "${letter}" in the alphabet`,
      test: (w) => w[0]! > letter,
    };
  },
  () => ({ text: 'it has exactly two vowels (a, e, i, o, u)', test: (w) => vowels(w) === 2 }),
  () => ({ text: 'its last letter is not "e"', test: (w) => !w.endsWith('e') }),
  () => ({
    text: 'its second letter comes earlier in the alphabet than its third letter',
    test: (w) => w[1]! < w[2]!,
  }),
];

/** Picks words and rules that leave between `min` and `max` survivors. */
function pickWords(
  rng: Rng,
  size: number,
  ruleCount: number,
  min: number,
  max: number,
): { words: string[]; rules: WordRule[]; kept: string[] } {
  for (;;) {
    const words = rng.sample(WORDS, size);
    const rules = rng.sample(WORD_RULES, ruleCount).map((build) => build(rng));
    const kept = words.filter((word) => rules.every((rule) => rule.test(word)));
    const eachRuleMatters = rules.every((rule) => words.some((word) => !rule.test(word)));
    if (kept.length >= min && kept.length <= max && eachRuleMatters) return { words, rules, kept };
  }
}

function constraints(rng: Rng, level: ExamLevel): Draft {
  const setup = {
    1: { size: 9, rules: 2, min: 2, max: 5 },
    2: { size: 18, rules: 3, min: 3, max: 6 },
    3: { size: 100, rules: 3, min: 18, max: 32 },
  }[level];
  const { words, rules, kept } = pickWords(rng, setup.size, setup.rules, setup.min, setup.max);
  const intro =
    `Here is a list of words:\n${words.join(', ')}\n\nKeep a word only if all of these are true:\n` +
    rules.map((rule) => `- ${rule.text}`).join('\n');
  if (level === 1) {
    return {
      body: `${intro}\n\nList the kept words in their original order.`,
      key: { kind: 'list', value: kept.join(',') },
      form: 'the kept words, separated by commas',
    };
  }
  if (level === 2) {
    const sorted = [...kept].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
    return {
      body: `${intro}\n\nList the kept words from shortest to longest. Put words of equal length in alphabetical order.`,
      key: { kind: 'list', value: sorted.join(',') },
      form: 'the kept words, separated by commas',
    };
  }
  const backwards = (word: string): string => [...word].reverse().join('');
  const sorted = [...kept].sort((a, b) => (backwards(a) < backwards(b) ? -1 : 1));
  return {
    body:
      `${intro}\n\nNow spell each kept word backwards, sort the backwards spellings alphabetically, ` +
      `and join the third letter of each backwards spelling, in that sorted order, into one string.`,
    key: { kind: 'text', value: sorted.map((word) => backwards(word)[2]).join('') },
    form: 'the joined letters, no spaces',
  };
}

// -----------------------------------------------------------------------------
// Assembly
// -----------------------------------------------------------------------------

const BUILDERS: Record<ExamCategory, (rng: Rng, level: ExamLevel) => Draft> = {
  arithmetic,
  dates,
  letters,
  tracking,
  logic,
  code,
  units,
  constraints,
};

/** Half of the paper is level 3, so strong models still have something to miss. */
const LEVEL_PLAN: readonly ExamLevel[] = [3, 1, 3, 2];
export const EXAM_SIZE = LEVEL_PLAN.length * EXAM_CATEGORIES.length;

/**
 * Builds one paper. Repeats use new questions from the same seed: asking the
 * same question again would add no independent evidence. Any prefix covers every
 * category and mixes levels, so `--limit` keeps the paper balanced.
 */
export function generateExam(seed: string, repeat = 1): ExamQuestion[] {
  return Array.from({ length: EXAM_SIZE }, (_, index) => {
    const block = Math.floor(index / EXAM_CATEGORIES.length);
    const position = index % EXAM_CATEGORIES.length;
    const category = EXAM_CATEGORIES[position]!;
    const level = LEVEL_PLAN[(block + position) % LEVEL_PLAN.length]!;
    const id = `exam-${repeat}-${String(index + 1).padStart(2, '0')}-${category}-l${level}`;
    const draft = BUILDERS[category](new Rng(`${seed}/${id}`), level);
    return {
      id,
      category,
      level,
      prompt:
        `${draft.body}\n\nWork it out without running code or using tools. ` +
        `Finish your reply with one line in exactly this form, with nothing after it:\nANSWER: <${draft.form}>`,
      key: draft.key,
      ...(draft.puzzle ? { puzzle: draft.puzzle } : {}),
    };
  });
}
