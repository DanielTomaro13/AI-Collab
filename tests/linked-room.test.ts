import { describe, expect, it } from 'vitest';
import { fenceQuestion, type CarryoverTurn, type ContextNote } from '../src/server/orchestrator/context-budget.js';
import { fenceTaggedBlock } from '../src/server/orchestrator/prompts.js';
import { fitIntoRoom, withinTokens, type ReadingMatter } from '../src/server/orchestrator/small-room.js';
import { tokensOf } from '../src/server/linked/fit.js';

/** What a linked AI with little room gets, and what is said about the rest. */

/** Text of about so many tokens that can be found again. */
const text = (name: string, tokens: number): string => {
  const words = Array.from({ length: Math.ceil(tokens / 1.6) }, () => name).join(' ');
  return words.slice(0, Math.floor((words.length * tokens) / tokensOf(words)));
};

const note = (tag: string, tokens: number): ContextNote => ({
  what: 'brief',
  text: text(tag, tokens),
  fence: (body) => fenceTaggedBlock(tag, body),
});

const turn = (n: number, tokens: number): CarryoverTurn => {
  const items = [
    { label: 'User', content: `question number ${'x'.repeat(n)}`, compactChars: 4000 },
    { label: 'study', content: text(`answer${'x'.repeat(n)}`, tokens), compactChars: 4000 },
  ];
  return {
    runId: `run${n}`,
    startedAt: n,
    text: items.map(({ label, content }) => `${label}: ${content}`).join('\n'),
    items,
    sideBySide: false,
  };
};

const QUESTION = 'What do you think of it?';

const matter = (overrides: Partial<ReadingMatter> = {}): ReadingMatter => ({
  notes: [],
  files: { shown: [], leftOut: [] },
  turns: [],
  question: fenceQuestion(QUESTION),
  results: [],
  texts: [],
  fence: (texts) => texts.map((one, i) => fenceTaggedBlock(`peer_${i}`, one)),
  before: [],
  after: [],
  ...overrides,
});

const MARK = /\[\.\.\.truncated \d+ chars\.\.\.\]/;
const blockOf = (prompt: string, tag: string): string => new RegExp(`<${tag}[ >][\\s\\S]*</${tag}>`).exec(prompt)?.[0] ?? '';

describe('what fits', () => {
  it('comes whole, with what stays the same first and the question after the conversation', () => {
    const { prompt, missed, fits } = fitIntoRoom(
      matter({
        notes: [note('room_brief', 50)],
        files: { shown: [{ name: 'list.txt', text: 'eggs', isNew: true }], leftOut: [] },
        turns: [turn(1, 40)],
        texts: ['a draft'],
        before: ['BEFORE'],
        after: ['AFTER'],
      }),
      5000,
      { project: () => 'PROJECT', before: ['RULES'], behind: ['BEHIND'] },
    );
    const places = ['<room_brief', 'eggs', '<recent_turns', 'PROJECT', 'RULES', QUESTION, 'BEFORE', 'a draft', 'AFTER', 'BEHIND'].map(
      (part) => prompt.indexOf(part),
    );
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places[0]).toBe(0);
    expect(missed).toEqual([]);
    expect(prompt).not.toContain('truncated');
    expect(fits).toBe(true);
  });

  it('never takes more than the room, whatever comes together', () => {
    for (const room of [600, 1500, 2764, 5529]) {
      const { prompt, fits } = fitIntoRoom(
        matter({
          notes: [note('user_profile', 400), note('room_brief', 1500), note('thread_summary', 2000)],
          files: { shown: [{ name: 'old.txt', text: text('old', 900), isNew: false }, { name: 'new.txt', text: text('new', 3000), isNew: true }], leftOut: ['older.txt'] },
          turns: Array.from({ length: 9 }, (_, i) => turn(i + 1, 700)),
          texts: [text('first', 4000), text('second', 900)],
        }),
        room,
        { project: (tokens) => text('project', tokens) },
      );
      expect(fits).toBe(true);
      expect(tokensOf(prompt)).toBeLessThanOrEqual(room);
      expect(prompt).toContain(QUESTION);
    }
  });
});

describe('what does not fit', () => {
  it('is cut in the notes in proportion, and they never take more than two fifths of the room', () => {
    const notes = [note('user_profile', 500), note('room_brief', 1500), note('thread_summary', 2000)];
    const { prompt, missed } = fitIntoRoom(matter({ notes, turns: [turn(1, 100)] }), 2000);
    const sizes = ['user_profile', 'room_brief', 'thread_summary'].map((tag) => tokensOf(blockOf(prompt, tag)));
    expect(sizes.reduce((a, b) => a + b)).toBeLessThanOrEqual(800);
    expect(sizes.reduce((a, b) => a + b)).toBeGreaterThan(650);
    expect(sizes[2]! / sizes[0]!).toBeGreaterThan(3);
    for (const tag of ['room_brief', 'thread_summary']) expect(blockOf(prompt, tag)).toMatch(MARK);
    expect(missed).toEqual(['notes']);
    expect(prompt).toContain('Say so in your answer when it matters');
  });

  it('are first the older turns, then the texts of teammates, and never the question', () => {
    const texts = [text('first', 500), text('second', 500)];
    const all = matter({ turns: [turn(1, 600), turn(2, 600)], texts });
    const some = fitIntoRoom(all, 1700);
    expect(some.missed).toEqual(['older']);
    expect(some.prompt).toContain(texts[0]);
    expect(some.prompt).toContain(texts[1]);

    const less = fitIntoRoom(all, 700);
    expect(less.missed.sort()).toEqual(['older', 'texts']);
    expect(less.prompt).not.toContain('recent_turns');
    expect(blockOf(less.prompt, 'peer_0')).toMatch(MARK);

    const least = fitIntoRoom({ ...all, question: fenceQuestion(text('why', 500)), texts: [] }, 100);
    expect(least).toMatchObject({ fits: false, prompt: fenceQuestion(text('why', 500)) });
  });

  it('is found also when not every part can give way', () => {
    const notes = [note('owner_profile', 900), note('project_brief', 900)];
    const { prompt, fits } = fitIntoRoom(matter({ notes, texts: Array.from({ length: 4 }, () => text('1234', 700)) }), 1000);
    expect(fits).toBe(true);
    expect(tokensOf(prompt)).toBeGreaterThan(900);
    // No text gets so short that it says nothing.
    for (const n of [0, 1, 2, 3]) expect(blockOf(prompt, `peer_${n}`).match(/1234/g)!.length).toBeGreaterThan(20);
  });

  it('is cut last in the text that the turn goes on with', () => {
    const texts = [text('early', 900), text('middle', 900), text('last', 900)];
    const { prompt } = fitIntoRoom(matter({ texts, whole: 2 }), 1500);
    expect(prompt).toContain(texts[2]);
    expect(blockOf(prompt, 'peer_0')).toMatch(MARK);
    expect(blockOf(prompt, 'peer_1')).toMatch(MARK);
    const small = fitIntoRoom(matter({ texts, whole: 2 }), 800).prompt;
    expect(tokensOf(blockOf(small, 'peer_2'))).toBeGreaterThan(5 * tokensOf(blockOf(small, 'peer_0')) - 200);
    // What a colleague found wrong with it can still be read.
    const checked = fitIntoRoom(matter({ texts: [text('check', 900), text('draft', 3000)], whole: 1 }), 2000).prompt;
    expect(tokensOf(blockOf(checked, 'peer_0'))).toBeGreaterThan(350);
    expect(tokensOf(blockOf(checked, 'peer_1'))).toBeGreaterThan(1000);
  });

  it('is the middle of new files, while earlier ones are only named', () => {
    const { prompt, missed } = fitIntoRoom(
      matter({
        files: {
          shown: [
            { name: 'last-week.txt', text: text('week', 700), isNew: false },
            { name: 'today.txt', text: `START ${text('today', 2000)} END`, isNew: true },
          ],
          leftOut: [],
        },
      }),
      1000,
    );
    expect(missed).toEqual(['files']);
    expect(prompt).toMatch(/START today[\s\S]*truncated \d+ chars[\s\S]*today.* END\n<\/attached_file>/);
    expect(prompt).toContain('<attached_file name="last-week.txt"');
    expect(prompt).not.toContain('week week');
  });

  it('is said of the results that a part of a workflow reads', () => {
    const result = { title: 'Prices', by: 'grok', text: text('price', 900), shortened: false };
    const { prompt, missed } = fitIntoRoom(matter({ results: [result] }), 600);
    expect(missed).toEqual(['texts']);
    expect(blockOf(prompt, 'earlier_result')).toMatch(MARK);
    expect(prompt).toContain('title="Prices" by="grok"');
    // The mark is explained once, whatever else was cut.
    const more = fitIntoRoom(matter({ results: [result], notes: [note('owner_profile', 900)] }), 600);
    expect(more.missed.sort()).toEqual(['notes', 'texts']);
    expect(more.prompt.split('stands where a piece is missing')).toHaveLength(2);
  });
});

describe('older turns', () => {
  const ROOM = 5000;
  const promptAfter = (turns: number, room = ROOM): string =>
    fitIntoRoom(matter({ turns: Array.from({ length: turns }, (_, i) => turn(i + 1, 450)) }), room).prompt;
  const beginningOf = (prompt: string): string => prompt.slice(0, prompt.indexOf('\n</recent_turns>'));

  it('keep the same beginning from question to question, so that a server reads only what is new', () => {
    let steps = 0;
    for (let n = 2; n <= 30; n += 1) {
      const [before, now] = [beginningOf(promptAfter(n - 1)), beginningOf(promptAfter(n))];
      if (now.startsWith(before)) continue;
      steps += 1;
      // In one step, down to half of the room.
      expect(tokensOf(now)).toBeLessThanOrEqual(ROOM / 2 + 50);
      expect(tokensOf(now)).toBeGreaterThan(ROOM / 4);
    }
    expect(steps).toBeGreaterThan(3);
    expect(steps).toBeLessThan(8);
  });

  it('do not move when the room changes a little', () => {
    for (const n of [9, 14, 20, 27]) expect(promptAfter(n, ROOM + 60)).toBe(promptAfter(n, ROOM + 260));
  });

  it('come back after a long question that had no room for them', () => {
    const turns = Array.from({ length: 11 }, (_, i) => turn(i + 1, 450));
    const usual = beginningOf(fitIntoRoom(matter({ turns }), ROOM).prompt);
    const long = fitIntoRoom(matter({ turns, question: fenceQuestion(text('long', 4000)) }), ROOM);
    expect(long.missed).toEqual(['older']);
    expect(tokensOf(beginningOf(long.prompt))).toBeLessThan(tokensOf(usual) / 2);
    expect(beginningOf(fitIntoRoom(matter({ turns: [...turns, turn(12, 450)] }), ROOM).prompt).startsWith(usual)).toBe(true);
  });

  it('are the newest ones when a long question leaves only a little', () => {
    const turns = Array.from({ length: 10 }, (_, i) => turn(i + 1, 90));
    const { prompt, fits } = fitIntoRoom(matter({ turns, question: fenceQuestion(text('long', 8000)) }), 7400);
    expect(fits).toBe(true);
    expect(prompt).toContain('question number xxxxxxxxxx\n');
    expect(prompt).not.toContain('question number x\n');
    const one = fitIntoRoom(matter({ turns: [turn(1, 1500)], question: fenceQuestion(text('long', 4000)) }), 4300).prompt;
    expect(blockOf(one, 'recent_turns')).toMatch(MARK);
  });

  it('are shortened when the newest one alone is too long', () => {
    const { prompt, missed } = fitIntoRoom(matter({ turns: [turn(1, 9000)] }), 2000);
    expect(missed).toEqual(['older']);
    expect(prompt).toContain('User: question number x\nstudy: answerx');
    expect(blockOf(prompt, 'recent_turns')).toMatch(MARK);
  });
});

describe('withinTokens', () => {
  it('asks for less until the text fits', () => {
    const code = 'const total = items.map((i) => i.price * 1.19);\n'.repeat(400);
    const asked: number[] = [];
    const fitted = withinTokens(1000, (bytes) => {
      asked.push(bytes);
      return code.slice(0, bytes);
    });
    expect(asked[0]).toBe(4000);
    expect(tokensOf(fitted)).toBeLessThanOrEqual(1000);
    expect(tokensOf(fitted)).toBeGreaterThan(800);
    expect(withinTokens(1000, (bytes) => (bytes < 5000 ? '' : code))).toBe('');
  });
});
