import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseCommand, resultWriter, runBench, type BenchIo } from '../bench/cli.js';
import {
  EXAM_CATEGORIES,
  addDays,
  addWorkingDays,
  applyMove,
  formatDate,
  generateExam,
  nextWeekday,
  reducedFraction,
  subtractMonths,
  type ExamQuestion,
} from '../bench/exam.js';
import { extractAnswer, gradeAnswer, type AnswerKey } from '../bench/grade.js';
import { clueHolds } from '../bench/logic-grid.js';
import { buildPlan, estimateCalls } from '../bench/plan.js';
import { MOCK_BANNER, buildComparison, buildReport, compareScores, score, type BenchResults } from '../bench/report.js';
import { parseEntries, readAvailability, type ItemOutcome, type ItemResult } from '../bench/runner.js';
import { resolveBenchSettings } from '../bench/server.js';
import { overlaps, wilson } from '../bench/stats.js';
import { DRAWING_CHECK_NOTE, buildContactSheet, checkSvg, extractSvg } from '../bench/svg.js';
import { ROUTING_PROMPTS, TEAMWORK_GROUPS, gradeFinishedWork, gradeHandoff, middleEntry, parseRegister, teamworkTasks } from '../bench/teamwork.js';
import { turnCalls } from '../bench/types.js';
import { scanForSecrets } from '../src/server/hooks/secret-guard.js';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import { benchHarness, E2E_TIMEOUT_MS } from './bench-harness.js';

const SEEDS = ['alpha', 'beta', 'gamma'];

function outcome(key: AnswerKey, reply: string): string {
  return gradeAnswer(key, reply).outcome;
}

describe('exact-match grading', () => {
  it('reads only the last ANSWER line and tolerates markdown around it', () => {
    expect(extractAnswer('ANSWER: 3\nI made a slip.\nANSWER: 4')).toBe('4');
    expect(extractAnswer('Working\n\n**ANSWER: 42**')).toBe('42');
    expect(extractAnswer('**ANSWER:** `ab c`.')).toBe('ab c');
    expect(extractAnswer('The answer: maybe 4')).toBeNull();
    expect(extractAnswer('My ANSWER: 4')).toBeNull();
    expect(extractAnswer('ANSWER:')).toBeNull();
    expect(extractAnswer('42')).toBeNull();
  });

  const cases: Array<{ key: AnswerKey; right: string[]; wrong: string[]; unusable: string[] }> = [
    {
      key: { kind: 'integer', value: '12045' },
      right: ['12045', '12,045', '+12045', '012045'],
      wrong: ['12044', '-12045', '120450', '1204'],
      unusable: ['12045 grams', '12045.0', '12,45', 'about 12045', 'twelve'],
    },
    {
      key: { kind: 'integer', value: '-7' },
      right: ['-7', '\u22127'],
      wrong: ['7'],
      unusable: ['minus 7'],
    },
    {
      key: { kind: 'fraction', value: '17/6' },
      right: ['17/6', '17 / 6'],
      wrong: ['6/17', '34/12', '17', '-17/6'],
      unusable: ['2 5/6', '2.8333', '17/6 plims'],
    },
    {
      key: { kind: 'date', value: '2027-03-01' },
      right: ['2027-03-01'],
      wrong: ['2027-02-28', '2027-01-03', '2026-03-01'],
      unusable: ['1 March 2027', '2027-3-1', '2027/03/01'],
    },
    {
      key: { kind: 'list', value: 'Ana,Ben,Cleo' },
      right: ['Ana, Ben, Cleo', 'ana,ben,cleo', '[Ana, Ben, Cleo]', '**Ana**, Ben, Cleo'],
      wrong: ['Ana, Cleo, Ben', 'Ana, Ben', 'Ana, Ben, Cleo, Dev', 'Ana Ben Cleo'],
      unusable: ['Ana,, Cleo'],
    },
    {
      key: { kind: 'text', value: 'QXDK' },
      right: ['QXDK', 'qxdk', '`QXDK`'],
      wrong: ['QXDKK', 'Q X D K', 'QXD', 'KDXQ'],
      unusable: [],
    },
  ];

  for (const { key, right, wrong, unusable } of cases) {
    it(`accepts "${key.value}" as ${key.kind} and rejects near misses`, () => {
      for (const given of right) expect(outcome(key, `Working\nANSWER: ${given}`), given).toBe('pass');
      for (const given of wrong) expect(outcome(key, `Working\nANSWER: ${given}`), given).toBe('fail');
      for (const given of unusable) expect(outcome(key, `Working\nANSWER: ${given}`), given).toBe('invalid');
      expect(outcome(key, `The result is ${key.value}.`)).toBe('invalid');
    });
  }
});

describe('exam generator', () => {
  const papers = SEEDS.map((seed) => generateExam(seed));
  const questions = papers.flat();
  const of = (category: string, level?: number): ExamQuestion[] =>
    questions.filter((q) => q.category === category && (level === undefined || q.level === level));

  it('builds the same paper from the same seed and different questions otherwise', () => {
    expect(generateExam('alpha')).toEqual(papers[0]);
    const prompts = (paper: ExamQuestion[]): string[] => paper.map((q) => q.prompt);
    const everything = [...prompts(papers[0]!), ...prompts(papers[1]!), ...prompts(generateExam('alpha', 2))];
    expect(new Set(everything).size).toBe(everything.length);
  });

  it('has at least 30 questions over every category and three levels, balanced from the start', () => {
    for (const paper of papers) {
      expect(paper.length).toBeGreaterThanOrEqual(30);
      expect(new Set(paper.map((q) => q.level))).toEqual(new Set([1, 2, 3]));
      expect(new Set(paper.slice(0, 8).map((q) => q.category))).toEqual(new Set(EXAM_CATEGORIES));
      expect(new Set(paper.slice(0, 4).map((q) => q.level))).toEqual(new Set([1, 2, 3]));
      expect(new Set(paper.map((q) => q.id)).size).toBe(paper.length);
    }
  });

  it('accepts its own answer for every question, rejects an altered one, and never gives it away', () => {
    for (const { id, key, prompt } of questions) {
      expect(outcome(key, `ANSWER: ${key.value}`), id).toBe('pass');
      expect(outcome(key, `ANSWER: ${key.value}1`), id).not.toBe('pass');
      expect(outcome(key, prompt), id).not.toBe('pass');
      expect(prompt).toContain('\nANSWER: <');
    }
  });

  it('writes prompts the app accepts as they are', () => {
    for (const { id, prompt } of questions) expect(scanForSecrets(prompt).matches, id).toEqual([]);
  });

  it('has exactly one solution for each logic grid, checked by trying every arrangement', () => {
    const orders = (n: number): number[][] =>
      n === 0 ? [[]] : orders(n - 1).flatMap((o) => Array.from({ length: n }, (_, i) => [...o.slice(0, i), n - 1, ...o.slice(i)]));
    for (const { id, puzzle, key } of of('logic').filter((q) => q.level < 3)) {
      const perms = orders(puzzle!.seats);
      let grids: number[][][] = [[]];
      for (const _ of puzzle!.categories) grids = grids.flatMap((grid) => perms.map((perm) => [...grid, perm]));
      const fitting = grids.filter((grid) => puzzle!.clues.every((clue) => clueHolds(clue, grid)));
      expect(fitting, id).toEqual([puzzle!.solution]);
      for (const dropped of puzzle!.clues) {
        const rest = puzzle!.clues.filter((clue) => clue !== dropped);
        expect(grids.filter((grid) => rest.every((clue) => clueHolds(clue, grid))).length, id).toBeGreaterThan(1);
      }
      expect(key.value.split(',')).toHaveLength(puzzle!.seats);
    }
  });

  it('has exactly one solution for each large grid, checked by seat-by-seat search', () => {
    for (const { id, puzzle } of of('logic', 3)) {
      const { seats, clues, categories, solution } = puzzle!;
      const items = categories.flatMap((c, category) => c.values.map((_, value) => ({ category, value })));
      const seatOf = categories.map((c) => c.values.map(() => -1));
      const ready = (clue: (typeof clues)[number]): boolean =>
        seatOf[clue.a.category]![clue.a.value]! >= 0 && (!('b' in clue) || seatOf[clue.b.category]![clue.b.value]! >= 0);
      const found: number[][][] = [];
      const place = (index: number): void => {
        const item = items[index];
        if (!item) {
          found.push(seatOf.map((row) => [...row]));
          return;
        }
        for (let seat = 0; seat < seats; seat++) {
          if (seatOf[item.category]!.includes(seat)) continue;
          seatOf[item.category]![item.value] = seat;
          if (clues.every((clue) => !ready(clue) || clueHolds(clue, seatOf))) place(index + 1);
          seatOf[item.category]![item.value] = -1;
        }
      };
      place(0);
      expect(found, id).toEqual([solution]);
    }
  });

  it('takes the expected program output from running the program shown', () => {
    for (const { id, prompt, key } of of('code')) {
      const source = /```js\n([\s\S]*?)\n```/.exec(prompt)![1]!;
      let printed = '';
      vm.runInNewContext(source, { console: { log: (value: unknown) => (printed += String(value)) } });
      expect(printed, id).toBe(key.value);
    }
  });

  it('agrees with a separate calculation for arithmetic, letters, queues and unit chains', () => {
    for (const { prompt, key } of of('arithmetic', 3)) {
      const [a, b] = /product (\d+) × (\d+)/.exec(prompt)!.slice(1).map(BigInt) as [bigint, bigint];
      const [add, modulus, factor] = [/Add (\d+) to R/, /divided by (\d+)/, /remainder by (\d+)/].map((re) => Number(re.exec(prompt)![1]));
      let remainder = 0;
      for (const digit of [...(a * b).toString()].reverse()) remainder = (remainder * 10 + Number(digit)) % modulus!;
      expect(String(((remainder + add!) % modulus!) * factor!)).toBe(key.value);
    }
    for (const { prompt, key } of of('letters', 3)) {
      const text = /\n\n([A-Z]{100,})\n/.exec(prompt)![1]!;
      const step = Number(/every (\d+) positions/.exec(prompt)![1]);
      const start = Number(/positions (\d+),/.exec(prompt)![1]);
      const picked = [...text].filter((c, i) => i + 1 >= start && (i + 1 - start) % step === 0 && !/[AEIOU]/.test(c));
      expect(picked.reverse().join('')).toBe(key.value);
    }
    for (const { prompt, key } of of('tracking')) {
      const start = /front to back: (.*?)\.\n/.exec(prompt)![1]!.split(', ');
      expect(key.value.split(',').sort()).toEqual([...start].sort());
    }
    for (const { prompt, key } of of('units').filter((q) => q.level > 1)) {
      const worth = [...prompt.matchAll(/^(\d+) (\w+) are worth (\d+) (\w+)\.$/gm)];
      const [, target, amount, source] = /How many (\w+) are (\d+) (\w+) worth/.exec(prompt)!;
      let [unit, top, bottom] = [source!, BigInt(amount!), 1n];
      while (unit !== target) {
        const fact = worth.find((m) => m[2] === unit)!;
        [unit, top, bottom] = [fact[4]!, top * BigInt(fact[3]!), bottom * BigInt(fact[1]!)];
      }
      const [n, d = '1'] = key.value.split('/');
      expect(BigInt(n!) * bottom).toBe(top * BigInt(d));
    }
  });

  it('calculates dates like an independent calendar walk', () => {
    const day = (text: string): Date => new Date(`${text}T00:00:00Z`);
    expect(formatDate(addDays(day('2028-02-28'), 2))).toBe('2028-03-01');
    expect(formatDate(addWorkingDays(day('2027-01-01'), 5))).toBe('2027-01-08');
    expect(formatDate(nextWeekday(day('2027-01-04'), 1))).toBe('2027-01-11');
    expect(formatDate(subtractMonths(day('2028-03-31'), 1))).toBe('2028-02-29');
    expect(formatDate(subtractMonths(day('2027-01-15'), 13))).toBe('2025-12-15');
    for (const { prompt, key } of of('dates', 2)) {
      const [, start, count] = /Start on (\S+) and count forward (\d+)/.exec(prompt)!;
      let [current, left] = [day(start!), Number(count)];
      while (left > 0) {
        current = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate() + 1));
        if (!['Sat', 'Sun'].includes(current.toUTCString().slice(0, 3))) left -= 1;
      }
      expect(current.toISOString().slice(0, 10)).toBe(key.value);
    }
  });

  it('applies queue moves and reduces fractions correctly', () => {
    const queue = ['A', 'B', 'C', 'D', 'E'];
    expect(applyMove(queue, { type: 'swap', a: 0, b: 3 }).join('')).toBe('DBCAE');
    expect(applyMove(queue, { type: 'to_front', name: 'C' }).join('')).toBe('CABDE');
    expect(applyMove(queue, { type: 'to_back', name: 'B' }).join('')).toBe('ACDEB');
    expect(applyMove(queue, { type: 'reverse', from: 1, to: 3 }).join('')).toBe('ADCBE');
    expect(applyMove(queue, { type: 'rotate', count: 2 }).join('')).toBe('CDEAB');
    expect(reducedFraction(84n, 36n)).toBe('7/3');
    expect(reducedFraction(84n, 12n)).toBe('7');
  });
});

const SHAPES = '<circle cx="5" cy="5" r="2"/>'.repeat(8);
const svg = (body: string, attributes = 'viewBox="0 0 100 100"'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;

describe('drawing checks', () => {
  it('takes the longest complete drawing out of a reply', () => {
    const drawing = svg(`${SHAPES}<svg x="1"><rect/></svg>`);
    expect(extractSvg(`A small one: ${svg('<rect/>')}\n\`\`\`svg\n${drawing}\n\`\`\`\nDone.`)).toBe(drawing);
    expect(extractSvg(`<svg ${SHAPES}`)).toBeNull();
    expect(extractSvg('I cannot draw.')).toBeNull();
  });

  it('finds the drawing when <svg> is also mentioned elsewhere', () => {
    const drawing = svg(SHAPES);
    const fenced = `\`\`\`svg\n${drawing}\n\`\`\``;
    expect(extractSvg(`I will build one self-contained \`<svg>\` with a viewBox.\n\n${fenced}`)).toBe(drawing);
    expect(extractSvg(`${fenced}\nEverything sits between \`<svg>\` and \`</svg>\`.`)).toBe(drawing);
    expect(extractSvg(`The \`<svg xmlns="http://www.w3.org/2000/svg">\` root:\n${fenced}\nThen \`</svg>\` closes it.`)).toBe(drawing);
    const commented = svg(`<!-- <svg> root -->${SHAPES}<!-- </svg> end -->`);
    expect(extractSvg(`\`\`\`svg\n${commented}\n\`\`\``)).toBe(commented);
    expect(extractSvg(`One \`<svg>\` root:\n${commented}\nThe last line is \`</svg>\`.`)).toBe(commented);
    const cutOff = drawing.slice(0, 120);
    expect(extractSvg(`\`\`\`svg\n${cutOff}\n\`\`\`\nThat one was cut off. Again:\n${fenced}`)).toBe(drawing);
    const brokenDrawing = svg(`${SHAPES}<g><!-- <svg> -->`);
    expect(extractSvg(brokenDrawing)).toBe(brokenDrawing);
  });

  it('accepts a complete drawing with a viewBox or a size', () => {
    expect(checkSvg(svg(SHAPES))).toMatchObject({ valid: true, renderable: true, shapes: 8, problems: [] });
    expect(checkSvg(svg(SHAPES, 'width="200" height="100px"')).valid).toBe(true);
    const gradient = '<defs><linearGradient id="g"/></defs><path fill="url(#g)" d="M0 0"/><use href="#g"/>';
    expect(checkSvg(svg(SHAPES + gradient)).valid).toBe(true);
  });

  it('accepts harmless animation, styles, labels and embedded pictures', () => {
    const extras = [
      '<title>A pelican // a bicycle</title><g aria-label="see https://example.com" data-note="//x" id="a"/>',
      '<style>/* wheels */ .w { fill: url(#g); stroke: url("#g") } @keyframes spin { to { transform: rotate(360deg) } }</style>',
      '<animateTransform attributeName="transform" type="rotate" values="0 5 5; 360 5 5" dur="2s"/><animate attributeName="fill" values="red;url(#g);blue" dur="1s"/>',
      '<image href="data:image/png;base64,iVBORw0KGgo="/><use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href=" #a "/>',
    ];
    for (const extra of extras) expect(checkSvg(svg(SHAPES + extra)).problems, extra).toEqual([]);
  });

  const broken: Array<[string, string, RegExp]> = [
    ['a missing closing tag', svg(`${SHAPES}<g>`), /well-formed/],
    ['a missing namespace', `<svg viewBox="0 0 9 9">${SHAPES}</svg>`, /namespace/],
    ['no size at all', svg(SHAPES, ''), /neither a viewBox/],
    ['an empty viewBox', svg(SHAPES, 'viewBox="0 0 0 0"'), /neither a viewBox/],
    ['too few shapes', svg('<rect/><rect/>'), /only 2 shapes/],
    ['shapes that are only defined', svg(`<defs>${SHAPES}</defs>`), /only 0 shapes/],
  ];
  for (const [name, source, problem] of broken) {
    it(`reports ${name}`, () => {
      const check = checkSvg(source);
      expect(check.valid).toBe(false);
      expect(check.problems.join()).toMatch(problem);
    });
  }

  const unsafe: Array<[string, string]> = [
    ['script elements', svg(`${SHAPES}<script>1</script>`)],
    ['event attributes', svg(`${SHAPES}<rect onload="x()"/>`)],
    ['embedded HTML', svg(`${SHAPES}<foreignObject/>`)],
    ['script links', svg(`${SHAPES}<a href="javascript:x()"/>`)],
    ['remote images', svg(`${SHAPES}<image href="https://example.com/a.png"/>`)],
    ['remote styles', svg(`${SHAPES}<style>@import "https://example.com/a.css";</style>`)],
    ['remote fills', svg(`${SHAPES}<rect fill="url(https://example.com/a.svg#b)"/>`)],
    ['document type declarations', `<!DOCTYPE svg>${svg(SHAPES)}`],
    ['a link that is animated', svg(`${SHAPES}<a href="#a"><animate attributeName="href" values="#a;javascript:x()"/></a>`)],
    ['a link that is set later', svg(`${SHAPES}<a href="#a"><set attributeName=" xlink:HREF " to="#b"/></a>`)],
    ['a remote address in a list of values', svg(`${SHAPES}<image><animate attributeName="x" values="#a; https://example.com/a.png"/></image>`)],
    ['a remote fill in a list of values', svg(`${SHAPES}<rect><animate attributeName="fill" values="red;url(//example.com/a.svg#b)"/></rect>`)],
    ['XHTML images', svg(`${SHAPES}<img xmlns="http://www.w3.org/1999/xhtml" srcset="https://example.com/a.png 1x"/>`)],
    ['XHTML page redirects', svg(`${SHAPES}<meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://example.com"/>`)],
    ['prefixed XHTML elements', svg(`${SHAPES}<h:p xmlns:h="http://www.w3.org/1999/xhtml"/>`)],
    ['remote image sets', svg(`${SHAPES}<style>rect { background: image-set("https://example.com/a.png" 1x) }</style>`)],
    ['relative image sets', svg(`${SHAPES}<rect style="background: -webkit-image-set('a.png' 1x)"/>`)],
    ['protocol-relative styles', svg(`${SHAPES}<style>rect { fill: url(//example.com/a.svg#b) }</style>`)],
    ['a url() that is never closed', svg(`${SHAPES}<style>rect { background: url(a.png</style>`)],
    ['script links split by control characters', svg(`${SHAPES}<a href=" java&#9;script:&#10;x()"/>`)],
    ['relative files', svg(`${SHAPES}<image href="a.png"/>`)],
    ['another base address', svg(`${SHAPES}`, 'viewBox="0 0 9 9" xml:base="https://example.com/"')],
  ];
  for (const [name, source] of unsafe) {
    it(`never shows a drawing with ${name}`, () => {
      expect(checkSvg(source)).toMatchObject({ valid: false, renderable: false });
    });
  }

  it('shows drawings as images on one self-contained page and says what the checks mean', () => {
    const base = { taskId: 'pelican', prompt: 'A <b>pelican</b>', repeat: 1 };
    const page = buildContactSheet(
      [
        { ...base, row: 'single:claude', svg: svg(SHAPES), note: 'Valid & fine', renderable: true },
        { ...base, row: 'council', svg: svg('<script>1</script>'), note: 'Unsafe', renderable: false },
      ],
      'Seed demo',
    );
    expect(page).toContain(`src="data:image/svg+xml;base64,${Buffer.from(svg(SHAPES)).toString('base64')}"`);
    expect(page.match(/<img /g)).toHaveLength(1);
    expect(page).not.toMatch(/<svg|<script|https?:/);
    expect(page).toContain("default-src 'none'");
    expect(page).toContain('A &lt;b&gt;pelican&lt;/b&gt;');
    expect(page).toContain('Valid &amp; fine');
    expect(page).toContain(DRAWING_CHECK_NOTE);
  });
});

describe('teamwork checks', () => {
  it('reads register lines and picks one from the middle of a long reply', () => {
    const lines = Array.from({ length: 60 }, (_, i) => {
      const nn = String(i + 1).padStart(2, '0');
      return `${nn} | Ship ${nn} | Captain ${nn} | Port | 19${nn} | ABC-10${nn}`;
    });
    const reply = `Here it is:\n${lines.join('\n')}`;
    expect(parseRegister(reply)).toHaveLength(60);
    const entry = middleEntry(reply)!;
    expect(entry.number).toBeGreaterThan(36);
    expect(entry.number).toBeLessThan(48);
    expect(entry.code).toBe(`ABC10${entry.number}`);
    expect(middleEntry(lines.slice(0, 10).join('\n'))).toBeNull();
  });

  it('accepts a hand-off only when the second part uses the first part exactly', () => {
    const reply = (part2: string, answer = 'Lumivora, QX4071'): string =>
      `## Part 1\nName: Lumivora, code QX4071\n\n## Part 2\n${part2}\n\nANSWER: ${answer}`;
    const good = 'Lumivora opens tonight. Book Lumivora with QX4071.';
    expect(gradeHandoff(reply(good)).outcome).toBe('pass');
    expect(gradeHandoff(reply('Lumivora opens tonight. Book with QX4071.')).outcome).toBe('fail');
    expect(gradeHandoff(reply('Lumivora opens. Book Lumivora now.')).outcome).toBe('fail');
    expect(gradeHandoff(reply('Lumivora opens. Book Lumivora with QX4072, not QX4071.')).outcome).toBe('fail');
    expect(gradeHandoff(reply('Luminora opens. Book Luminora with QX4071.')).outcome).toBe('fail');
    expect(gradeHandoff(reply(good, '')).outcome).toBe('invalid');
    // What an answer says about other drafts stands outside of the two parts.
    expect(gradeHandoff(`Compared: QX4071, ML4829.\n\n${reply(good)}\n\nThe draft with NM4827 is as good.`).outcome).toBe('pass');
    expect(gradeHandoff('ANSWER: Lumivora, QX4071').outcome).toBe('invalid');
  });

  it('accepts a list only when the reply starts with the whole of it', () => {
    const lines = (count: number) => Array.from({ length: count }, (_, i) => `${i + 1}. Thing ${i + 1}`).join('\n');
    const review = `## Consensus\nAll agents agree on the list. ${'Claude adds a point. '.repeat(12)}`;
    const outcome = (reply: string) => gradeFinishedWork(reply, 15).outcome;
    expect(outcome(lines(15))).toBe('pass');
    expect(outcome(`## Packing list\n\n\`\`\`\n${lines(15)}\n\`\`\`\n\n## Agreement and open points\nAll agreed.`)).toBe('pass');
    // The work below a review of the drafts, as earlier final answers had it.
    expect(outcome(`${review}\n\n${lines(15)}`)).toBe('fail');
    expect(outcome(`${review}\n\n## Recommended Action\nUse the list of Grok and change:\n${lines(3)}`)).toBe('invalid');
    expect(outcome(lines(14))).toBe('invalid');
  });

  it('covers every check early, uses each mode only where it applies, and asks routing prompts once', () => {
    const tasks = teamworkTasks('alpha', 1);
    expect(new Set(tasks.map((t) => t.group))).toEqual(new Set(Object.values(TEAMWORK_GROUPS)));
    const auto = tasks.filter((t) => t.modes.includes('auto')).slice(0, 8);
    expect(new Set(auto.map((t) => t.group)).size).toBe(4);
    for (const task of tasks) {
      expect(scanForSecrets(task.prompt).matches, task.id).toEqual([]);
      if (task.group === TEAMWORK_GROUPS.correction) expect(task.modes).toEqual(['council', 'collaborate']);
      if (task.group === TEAMWORK_GROUPS.extraRound) expect(task.modes).toEqual(['council']);
    }
    expect(teamworkTasks('alpha', 2).some((t) => t.id.includes('route'))).toBe(false);
    expect(ROUTING_PROMPTS.filter((p) => p.team).length).toBeGreaterThanOrEqual(6);
    expect(ROUTING_PROMPTS.filter((p) => !p.team).length).toBeGreaterThanOrEqual(6);
  });
});

function item(row: string, result: ItemOutcome, extra: Partial<ItemResult> = {}): ItemResult {
  return {
    taskId: 'exam-1-01-arithmetic-l3', suite: 'exam', group: 'Exam', title: 'arithmetic, level 3', level: 3,
    category: 'arithmetic', repeat: 1, entry: row, row, outcome: result, detail: 'Detail', errorCode: null,
    prompt: 'Question', expected: '4', given: '5', finalText: 'ANSWER: 5', resolvedMode: 'parallel',
    agentsUsed: ['claude'], models: ['m'], degraded: false, latencyMs: 2000, modelMessages: 1, routerCalls: 0,
    inputTokens: 100, outputTokens: 50, cachedTokens: null, estimatedCostUsd: 0.01, ...extra,
  };
}

function resultsOf(items: ItemResult[], extra: Partial<BenchResults> = {}): BenchResults {
  return {
    version: 1, mock: false, interrupted: false, startedAt: '2027-01-01T00:00:00.000Z', finishedAt: '2027-01-01T01:00:00.000Z',
    settings: {
      suites: ['exam'], modes: [], providers: { claude: { transport: 'cli-oneshot', available: true, reason: null } },
      runs: 1, seed: 'alpha', limit: null, quality: 'fast', concurrency: 2, timeoutSeconds: 900, serverCommit: 'abc1234', serverModified: false,
    },
    callEstimate: { usual: 1, max: 1 }, items, ...extra,
  };
}

const many = (row: string, passed: number, total: number): ItemResult[] =>
  Array.from({ length: total }, (_, i) => item(row, i < passed ? 'pass' : 'fail', { taskId: `exam-${i}`, prompt: `Question ${i}` }));

describe('statistics and report', () => {
  it('computes 95% Wilson intervals', () => {
    const round = (passed: number, total: number): number[] => {
      const interval = wilson(passed, total)!;
      return [interval.low, interval.high].map((v) => Number(v.toFixed(4)));
    };
    // Reference values from the closed formula with z = 1.96.
    expect(round(23, 30)).toEqual([0.5907, 0.8821]);
    expect(round(0, 10)).toEqual([0, 0.2775]);
    expect(round(10, 10)).toEqual([0.7225, 1]);
    expect(wilson(0, 0)).toBeNull();
    expect(overlaps({ low: 0.1, high: 0.4 }, { low: 0.4, high: 0.8 })).toBe(true);
    expect(overlaps({ low: 0.1, high: 0.4 }, { low: 0.5, high: 0.8 })).toBe(false);
  });

  it('counts errors and skipped items apart from wrong answers', () => {
    const s = score('a', [item('a', 'pass'), item('a', 'fail'), item('a', 'invalid'), item('a', 'infra'), item('a', 'skipped')]);
    expect(s).toMatchObject({ passed: 1, total: 3, wrong: 1, invalid: 1, infra: 1, skipped: 1 });
  });

  it('names a difference only when the intervals do not overlap', () => {
    const scores = (...pairs: Array<[string, number, number]>) => pairs.map(([row, p, n]) => score(row, many(row, p, n)));
    expect(compareScores(scores(['a', 23, 30], ['b', 18, 30]))).toEqual(['No clear difference: all the 95% intervals overlap.']);
    expect(compareScores(scores(['a', 5, 30], ['b', 28, 30]))).toEqual([
      'b passed clearly more often than a (28/30 (93%) against 5/30 (17%)).',
    ]);
    expect(compareScores(scores(['a', 5, 30], ['b', 0, 0]))).toEqual([]);
  });

  it('writes sample sizes, intervals, labelled cost estimates and error reasons', () => {
    const report = buildReport(
      resultsOf([
        ...many('single:claude', 23, 30),
        ...many('council', 20, 30),
        item('council', 'infra', { errorCode: 'CLI_SUBSCRIPTION_CAP', detail: 'Usage limit' }),
        item('single:grok', 'skipped', { detail: 'grok is not available: login missing' }),
      ]),
    );
    expect(report).toContain('| single:claude | 23/30 (77%) | 59% to 88% |');
    expect(report).toContain('Estimated cost (USD)');
    expect(report).toContain('not charged');
    expect(report).toContain('1 x council: error CLI_SUBSCRIPTION_CAP, Usage limit');
    expect(report).toContain('| single:grok | none judged | - |');
    expect(report).toContain('No clear difference');
    expect(report).not.toMatch(/winner|best/i);
    expect(report).not.toContain(MOCK_BANNER);
  });

  it('never compares mock results and says that they are meaningless', () => {
    const report = buildReport(resultsOf([...many('a', 0, 30), ...many('b', 30, 30)], { mock: true }));
    expect(report).toContain(MOCK_BANNER);
    expect(report).not.toMatch(/clearly more often|No clear difference/);
  });

  it('compares two runs only on the questions judged in both', () => {
    const before = resultsOf([...many('council', 2, 20), item('council', 'infra', { taskId: 'x' })]);
    const after = resultsOf([...many('council', 18, 20), item('council', 'pass', { taskId: 'x' })]);
    const text = buildComparison(before, after);
    expect(text).toContain('| Exam | council | 2/20 (10%), 3% to 30% | 18/20 (90%), 70% to 97% | 16 | 0 | yes, better |');
    expect(text).toContain('Only the 20 results');
    expect(buildComparison(before, before)).toContain('| 0 | 0 | no |');
    expect(buildComparison(before, resultsOf([], { settings: { ...before.settings, seed: 'other' } }))).toContain('The seeds differ');
  });
});

describe('saving results', () => {
  let folder: string;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-bench-save-'));
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('checks and writes each drawing once, however often the results are saved', () => {
    const drawing = (id: string): ItemResult =>
      item('single:claude', 'pass', { suite: 'pelican', taskId: id, title: id, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9">${SHAPES}</svg>` });
    const save = resultWriter(folder);
    const first = drawing('one');
    expect(save(resultsOf([first])).items[0]!.svgFile).toBe('drawings/single-claude-one.svg');
    fs.rmSync(path.join(folder, 'drawings', 'single-claude-one.svg'));
    const saved = save(resultsOf([first, drawing('two')]));
    expect(fs.readdirSync(path.join(folder, 'drawings'))).toEqual(['single-claude-two.svg']);
    expect(saved.items.map((i) => i.svgFile)).toEqual(['drawings/single-claude-one.svg', 'drawings/single-claude-two.svg']);
    expect(saved.items[0]).not.toHaveProperty('svg');
    expect(fs.readFileSync(path.join(folder, 'drawings.html'), 'utf8').match(/<img /g)).toHaveLength(2);
  });
});

describe('options, planning and call estimate', () => {
  const capture = (): { io: BenchIo; out: () => string; err: () => string } => {
    let [out, err] = ['', ''];
    return {
      io: { stdout: (t) => void (out += t), stderr: (t) => void (err += t), confirm: null, baseEnv: { PATH: process.env.PATH }, envFilePath: '/nonexistent/.env' },
      out: () => out,
      err: () => err,
    };
  };

  it('rejects unknown or impossible options', () => {
    expect(() => parseCommand(['--suite', 'poetry'])).toThrow('Unknown --suite "poetry"');
    expect(() => parseCommand(['--runs', '0'])).toThrow('--runs must be a whole number');
    expect(() => parseCommand(['--quality', 'best'])).toThrow('fast or deep');
    expect(() => parseCommand(['--nonsense'])).toThrow();
    expect(() => parseEntries(['relay'], ['claude'])).toThrow('Unknown mode');
    expect(() => parseEntries(['single:grok'], ['claude'])).toThrow('not in --providers');
  });

  it('counts calls from the steps of each mode', () => {
    expect(turnCalls('single', 1)).toEqual({ usual: 1, max: 1 });
    expect(turnCalls('parallel', 3)).toEqual({ usual: 3, max: 3 });
    expect(turnCalls('council', 3)).toEqual({ usual: 7, max: 10 });
    expect(turnCalls('collaborate', 3)).toEqual({ usual: 8, max: 21 });
    expect(turnCalls('collaborate', 4).usual).toBe(10);
    expect(turnCalls('auto', 3).max).toBe(turnCalls('collaborate', 3).max + 1);
  });

  it('applies --limit to each suite and entry, and --runs with new questions', () => {
    const entries = parseEntries(['single', 'council'], ['claude', 'grok']);
    const plan = buildPlan({ suites: ['pelican', 'exam'], entries, runs: 2, seed: 'alpha', limit: 2 });
    expect(plan).toHaveLength(2 * 2 * 2 * 3);
    const exam = plan.filter((p) => p.task.suite === 'exam' && p.entry.id === 'council').map((p) => p.task.prompt);
    expect(new Set(exam).size).toBe(4);
    expect(estimateCalls(plan, 2)).toMatchObject({ tasks: 24, usual: 16 + 8 * 5, max: 16 + 8 * 7 });
  });

  it('prints the estimate for --dry-run without starting anything', async () => {
    const { io, out, err } = capture();
    expect(await runBench(['--dry-run', '--suite', 'exam', '--modes', 'single:claude,council', '--limit', '5'], io)).toBe(0);
    expect(out()).toMatch(/exam single:claude +5 +5 +5\n/);
    expect(out()).toMatch(/exam council +5 +45 +65\n/);
    expect(out()).toMatch(/Total +10 +50 +70\n/);
    expect(err()).toBe('');
    const asJson = capture();
    await runBench(['--dry-run', '--json', '--suite', 'pelican', '--modes', 'single:claude'], asJson.io);
    expect(JSON.parse(asJson.out())).toMatchObject({ dryRun: true, tasks: 3, usual: 3, max: 3 });
  });

  it('leaves modes that need a second provider out of the dry run and says so', async () => {
    const { io, out } = capture();
    await runBench(['--dry-run', '--suite', 'exam', '--providers', 'claude', '--modes', 'single,council,collaborate', '--limit', '3'], io);
    expect(out()).toMatch(/Total +3 +3 +3\n/);
    expect(out()).not.toMatch(/exam (council|collaborate)/);
    expect(out()).toContain('6 tasks need at least two providers that are ready');
  });

  it('explains why a provider cannot be used', () => {
    const health = (provider: ProviderId, extra: Partial<ProviderHealth>): ProviderHealth =>
      ({ provider, enabled: true, ready: true, authStatus: 'ok', transport: 'cli-oneshot', ...extra }) as ProviderHealth;
    const availability = readAvailability(
      ['claude', 'grok', 'antigravity'],
      [health('claude', {}), health('grok', { authStatus: 'missing' }), health('antigravity', { ready: false, lastErrorCode: 'CLI_NOT_FOUND' })],
    );
    expect([...availability.values()]).toEqual([null, 'login missing', 'CLI_NOT_FOUND']);
  });
});

describe('benchmark runs against a temporary server', () => {
  const { bench, standIns, leftovers, inside, checkout } = benchHarness();

  it('completes every suite and mode with the mock provider and deletes its data', async () => {
    const { code, results, stdout } = await bench(['--limit', '1', '--concurrency', '4', '--seed', 'alpha'], {
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
    });
    expect(code).toBe(0);
    expect(results!.mock).toBe(true);
    expect(results!.interrupted).toBe(false);
    expect(new Set(results!.items.map((i) => i.suite))).toEqual(new Set(['pelican', 'exam', 'teamwork']));
    expect(new Set(results!.items.map((i) => i.row))).toEqual(
      new Set([
        'single:antigravity', 'single:claude', 'single:grok', 'single:codex', 'auto', 'parallel/antigravity', 'parallel/claude', 'parallel/grok', 'parallel/codex', 'council', 'collaborate',
      ]),
    );
    expect(results!.items.filter((i) => i.outcome === 'infra')).toEqual([]);
    for (const i of results!.items.filter((r) => r.suite === 'exam')) {
      expect(i.outcome).toBe('invalid');
      expect(i.modelMessages).toBeGreaterThan(0);
      expect(i.modelMessages).toBeLessThanOrEqual(turnCalls(i.entry.startsWith('single') ? 'single' : (i.entry as 'council'), 4).max);
      expect(i.finalText).toBeTruthy();
      expect(i.latencyMs).toBeGreaterThan(0);
    }
    expect(stdout).toContain(MOCK_BANNER);
    expect(fs.readFileSync(inside('out', 'report.md'), 'utf8')).toContain(MOCK_BANNER);
    expect(fs.readFileSync(inside('out', 'drawings.html'), 'utf8')).toContain('Mock provider');
    expect(leftovers()).toEqual([]);
    expect(fs.existsSync(inside('owner'))).toBe(false);
  }, E2E_TIMEOUT_MS);

  it('judges real CLI answers, and counts a reached limit as an error followed by skipped items', async () => {
    const exam = generateExam('alpha').slice(0, 4);
    const answers = [
      { find: exam[0]!.prompt.slice(0, 120), reply: `ANSWER: ${exam[0]!.key.value}` },
      { find: exam[1]!.prompt.slice(0, 120), reply: 'ANSWER: 1999-01-01' },
      { find: exam[2]!.prompt.slice(0, 120), reply: 'LIMIT' },
    ];
    const args = ['--suite', 'exam', '--modes', 'single', '--providers', 'claude,antigravity', '--limit', '4', '--seed', 'alpha', '--concurrency', '1'];
    const env = { ...standIns(answers), ANTIGRAVITY_BIN: inside('missing') };

    const refused = await bench(args, env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('Add --yes to start');
    expect(refused.results).toBeNull();

    const { code, results, stderr } = await bench([...args, '--yes'], env);
    expect(code).toBe(0);
    expect(stderr).toContain('Skipping antigravity: ');
    expect(stderr).toMatch(/Total +4 +4 +4\n/);
    const claude = results!.items.filter((i) => i.row === 'single:claude');
    expect(claude.map((i) => i.outcome)).toEqual(['pass', 'fail', 'infra', 'skipped']);
    expect(claude[0]).toMatchObject({ expected: exam[0]!.key.value, estimatedCostUsd: 0.002, inputTokens: 10, outputTokens: 5, modelMessages: 1 });
    expect(claude[2]!.errorCode).toBe('CLI_SUBSCRIPTION_CAP');
    expect(claude[3]!.detail).toContain('CLI_SUBSCRIPTION_CAP earlier in this benchmark');
    expect(results!.items.filter((i) => i.row === 'single:antigravity').every((i) => i.outcome === 'skipped')).toBe(true);
    expect(results!.mock).toBe(false);
  }, E2E_TIMEOUT_MS);

  it('judges every conversation check in Council and Collaborate, including corrections sent mid-run', async () => {
    const { results } = await bench(
      ['--suite', 'teamwork', '--modes', 'council,collaborate', '--providers', 'claude,grok', '--seed', 'alpha', '--concurrency', '4', '--yes'],
      standIns([]),
    );
    const items = results!.items;
    expect(new Set(items.map((i) => i.group)).size).toBe(5);
    expect(items.filter((i) => i.outcome === 'infra' || i.outcome === 'invalid')).toEqual([]);
    // The stand-ins know nothing about the correction unless the app passes it on.
    const early = items.filter((i) => i.taskId.endsWith('correction-early'));
    expect(early.map((i) => [i.row, i.outcome])).toEqual([['council', 'pass'], ['collaborate', 'pass']]);
    expect(early[0]!.agentsUsed.sort()).toEqual(['claude', 'grok']);
    expect(items.filter((i) => i.group === TEAMWORK_GROUPS.handoff).map((i) => i.outcome)).toEqual(['pass', 'pass', 'pass', 'pass']);
  }, E2E_TIMEOUT_MS);

  it.each([
    ['grok', 'GROK'],
    ['codex', 'CODEX'],
  ])("uses the owner's %s login folder without changing its login, also on a checkout without the setting", async (id, setting) => {
    const older = checkout('config.ts', `AI_COLLAB_${setting}_HOME_DIR`, 'NOT_A_SETTING');
    const home = inside('owner', `${id}-home`);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, 'auth.json'), '{"login":"sample"}', { mode: 0o600 });
    const question = generateExam('alpha')[0]!;
    const { code, results } = await bench(
      ['--suite', 'exam', '--modes', `single:${id}`, '--providers', id, '--limit', '1', '--seed', 'alpha', '--yes', '--server-dir', older],
      standIns([{ find: question.prompt.slice(0, 120), reply: `ANSWER: ${question.key.value}` }]),
    );
    expect(code).toBe(0);
    expect(results!.items.map((i) => i.outcome)).toEqual(['pass']);
    expect(fs.readFileSync(inside('bin', `${id}-home.txt`), 'utf8')).toBe(home);
    expect(fs.readFileSync(path.join(home, 'auth.json'), 'utf8')).toBe('{"login":"sample"}');
    expect(leftovers()).toEqual([]);
  }, E2E_TIMEOUT_MS);

  it('stops running tasks on request and still writes what it has', async () => {
    const controller = new AbortController();
    const { code, results } = await bench(
      ['--suite', 'exam', '--modes', 'council', '--limit', '6', '--concurrency', '1'],
      { AI_COLLAB_DEFAULT_TRANSPORT: 'mock' },
      {
        signal: controller.signal,
        stdout: () => {},
        stderr: (t) => {
          if (t.includes('1/6')) controller.abort();
        },
      },
    );
    expect(code).toBe(130);
    expect(results!.interrupted).toBe(true);
    expect(results!.items.map((i) => i.outcome)).toEqual(['invalid', ...Array.from({ length: 5 }, () => 'skipped')]);
    expect(leftovers()).toEqual([]);
  }, E2E_TIMEOUT_MS);

  it("keeps the owner's provider settings but none that expose or bill", () => {
    fs.writeFileSync(
      inside('.env'),
      'HOST=0.0.0.0\nALLOW_NON_LOOPBACK=true\nAUTO_API_FALLBACK=true\nCLAUDE_BIN=/opt/cli/claude\nGROK_MODEL_FAST=some-model\nTAILSCALE_ALLOWED_LOGINS=owner\n',
    );
    const { env, grokHomeDir } = resolveBenchSettings({ CLAUDE_BIN: '/env/claude', AI_COLLAB_DATA_DIR: inside() }, inside('.env'), ['claude', 'grok']);
    expect(env).toMatchObject({
      HOST: '127.0.0.1', ALLOW_NON_LOOPBACK: 'false', AUTO_API_FALLBACK: 'false', TAILSCALE_ALLOWED_LOGINS: '',
      AI_COLLAB_DEV_NO_AUTH: 'false', CLAUDE_BIN: '/env/claude', GROK_MODEL_FAST: 'some-model', MAX_DAILY_COST_USD: '0',
      ANTIGRAVITY_BIN: 'ai-collab-bench-not-used', MAX_RUN_COST_USD: '0',
    });
    expect(grokHomeDir).toBeNull();
    const paid = resolveBenchSettings({ CLAUDE_TRANSPORT: 'api', MAX_DAILY_COST_USD: '3', AI_COLLAB_DATA_DIR: inside() }, '/nonexistent/.env');
    expect(paid.apiProviders).toEqual(['claude']);
    expect(paid.env.MAX_DAILY_COST_USD).toBe('3');
  });
});
