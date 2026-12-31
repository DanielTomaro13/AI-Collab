import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { MemoryStore } from '../src/server/memory/store.js';
import type { AppError } from '../src/shared/errors.js';
import { MEMORY_LIMITS, type AnswerSuggestion, type SaveLine } from '../src/shared/memory.js';
import type { ProviderId } from '../src/shared/types.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let db: DbClient;
let repo: Repository;
let now: number;
let memory: MemoryStore;
let made = 0;

beforeEach(() => {
  db = new DbClient(':memory:');
  repo = new Repository(db);
  now = Date.UTC(2026, 11, 12, 10);
  memory = new MemoryStore(db, () => now);
});
afterEach(() => db.close());

const id = (n: number) => `line-${String(n).padStart(4, '0')}`;
const add = (n: number, text: string, agent: ProviderId | null = null, more: Partial<SaveLine> = {}) =>
  memory.save(id(n), { text, agent, basedOn: null, ...more });
const texts = () => memory.lines().map(({ text }) => text);
/** A line of so many characters that is like no other. */
const long = (chars: number = MEMORY_LIMITS.line) => `${++made} `.padEnd(chars, 'x');

function refused(work: () => unknown): Pick<AppError, 'status' | 'message' | 'line'> {
  try {
    work();
  } catch (err) {
    const { status, message, line } = err as AppError;
    return { status, message, ...(line ? { line } : {}) };
  }
  throw new Error('It was not refused.');
}

/** A question in a conversation of its own, with a sentence of it that waits for the owner. */
function suggestion(text: string, agent: ProviderId | null = null) {
  const thread = repo.createThread({ title: 'Menu prices' });
  const { run } = repo.createRun({
    threadId: thread.id,
    mode: 'parallel',
    quality: 'fast',
    selectedAgents: ['claude'],
    status: 'completed',
  });
  const message = repo.createMessage({ threadId: thread.id, runId: run.id, role: 'user', kind: 'prompt', content: text });
  const isNew = memory.addSuggestion({ runId: run.id, threadId: thread.id, messageId: message.id, agent, text });
  const own = () => memory.view().waiting.find(({ runId }) => runId === run.id);
  return { isNew, thread, message, run, id: own()?.id ?? '' };
}
const answer = (suggested: { id: string }, given: AnswerSuggestion) => memory.answer(suggested.id, given).answer;

describe('what is remembered', () => {
  it('is kept with whom it is for, its day and where it came from', () => {
    expect(memory.view()).toEqual({ lines: [], waiting: [], suggests: false, refused: 0 });
    const thread = repo.createThread({ title: 'Menu prices' });
    const message = repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content: 'Use euros.' });
    add(1, '  Answer in\n British  English. ');
    now += MINUTE;
    add(2, 'Use euros.', 'grok', { from: { threadId: thread.id, messageId: message.id } });
    expect(memory.lines()).toEqual([
      {
        id: id(1), agent: null, text: 'Answer in British English.', cameFrom: 'written',
        threadId: null, threadTitle: null, messageId: null, createdAt: now - MINUTE, updatedAt: now - MINUTE,
      },
      {
        id: id(2), agent: 'grok', text: 'Use euros.', cameFrom: 'message',
        threadId: thread.id, threadTitle: 'Menu prices', messageId: message.id, createdAt: now, updatedAt: now,
      },
    ]);
  });

  it('stays when its conversation is deleted, without the link', () => {
    const thread = repo.createThread({ title: 'Menu prices' });
    const message = repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content: 'Use euros.' });
    add(1, 'Use euros.', null, { from: { threadId: thread.id, messageId: message.id } });
    repo.deleteThread(thread.id);
    expect(memory.lines()).toMatchObject([{ text: 'Use euros.', cameFrom: 'message', threadId: null, threadTitle: null, messageId: null }]);
    // Remembered on another device a moment after that.
    add(2, 'Prices with tax.', null, { from: { threadId: thread.id, messageId: message.id } });
    expect(memory.lines()[1]).toMatchObject({ cameFrom: 'message', threadId: null, messageId: null });
  });

  it('is one sentence of at most 200 characters', () => {
    expect(add(1, 'x'.repeat(200)).line.text).toHaveLength(200);
    expect(refused(() => add(2, 'x'.repeat(201)))).toEqual({ status: 422, message: 'One line can have at most 200 characters. Make it shorter.' });
    expect(refused(() => add(2, ' \n '))).toEqual({ status: 422, message: 'Write something first.' });
    expect(texts()).toHaveLength(1);
  });

  it('is not remembered twice', () => {
    add(1, 'Keep it short.');
    expect(refused(() => add(2, ' keep it  SHORT.', 'grok'))).toEqual({ status: 422, message: 'This is remembered already.' });
    add(3, 'Use euros.', 'grok');
    // For another one, and for all, it says more than before.
    add(4, 'Use euros.', 'claude');
    add(5, 'Use euros.');
    expect(texts()).toHaveLength(4);
  });
});

describe('a line that is saved', () => {
  it('is saved once, however often the request comes', () => {
    const first = add(1, 'Keep it short.');
    now += MINUTE;
    expect(add(1, 'Keep it short.').line).toEqual(first.line);
    expect(texts()).toEqual(['Keep it short.']);
  });

  it('is never written over when another device changed it', () => {
    const { line } = add(1, 'Keep it short.');
    now += MINUTE;
    const newest = add(1, 'Keep it very short.', 'grok', { basedOn: line.updatedAt }).line;
    expect(newest).toMatchObject({ agent: 'grok', createdAt: line.createdAt, updatedAt: now });
    expect(refused(() => add(1, 'Write a lot.', null, { basedOn: line.updatedAt }))).toEqual({
      status: 409,
      message: 'This was changed on another device.',
      line: newest,
    });
    memory.remove(id(1));
    expect(refused(() => add(1, 'Write a lot.', null, { basedOn: newest.updatedAt }))).toEqual({
      status: 404,
      message: 'This was deleted on another device.',
    });
    expect(texts()).toEqual([]);
  });

  it('gets a new time with every change, also within the same moment', () => {
    const { line } = add(1, 'Keep it short.');
    const second = add(1, 'Keep it very short.', null, { basedOn: line.updatedAt }).line;
    expect(second.updatedAt).toBeGreaterThan(line.updatedAt);
  });

  it('comes back after a delete as it was, and at its old place', () => {
    const thread = repo.createThread({ title: 'Menu prices' });
    const message = repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content: 'Use euros.' });
    const from = { threadId: thread.id, messageId: message.id };
    const { line } = add(1, 'Use euros.', 'grok', { from });
    now += MINUTE;
    add(2, 'Keep it short.');
    expect(memory.remove(id(1))).toEqual(line);
    expect(memory.remove(id(1))).toBeNull();
    now += MINUTE;
    const { cameFrom, createdAt } = line;
    const back = memory.save(id(1), { text: line.text, agent: line.agent, basedOn: null, from, was: { cameFrom, createdAt } });
    expect(back).toEqual({ line: { ...line, updatedAt: now } });
    expect(texts()).toEqual(['Use euros.', 'Keep it short.']);
  });

  it('is offered suggestions with the very first one, and never again', () => {
    expect(add(1, 'Keep it short.')).toHaveProperty('offer', true);
    expect(add(2, 'Use euros.')).not.toHaveProperty('offer');
    memory.clear();
    expect(add(3, 'Use euros.')).not.toHaveProperty('offer');
  });

  it('is offered nothing when the owner found the switch already', () => {
    memory.setSuggests(true);
    memory.setSuggests(false);
    expect(add(1, 'Keep it short.')).not.toHaveProperty('offer');
  });
});

describe('the room of 3,000 characters', () => {
  const fill = (from: number, count: number, agent: ProviderId | null) => {
    for (let n = from; n < from + count; n += 1) add(n, long(), agent);
  };

  it('counts the lines for all and those only for one AI together', () => {
    fill(1, 10, null);
    fill(11, 5, 'grok');
    expect(refused(() => add(20, 'Keep it short.', 'grok'))).toEqual({
      status: 422,
      message: 'The memory for Grok is full (3,000 of 3,000 characters). Delete something first.',
    });
    add(20, 'Keep it short.', 'claude');
  });

  it('lets the fullest AI decide about a line for all', () => {
    fill(1, 10, null);
    fill(11, 2, 'claude');
    fill(21, 4, 'grok');
    add(30, long(140), 'grok');
    expect(refused(() => add(31, long(61)))).toEqual({
      status: 422,
      message: 'The memory for Grok is full (2,940 of 3,000 characters). Delete something first.',
    });
    add(31, long(60));
    expect(refused(() => add(32, 'Use euros.')).message).toContain('for Grok is full (3,000 of 3,000');
  });

  it('names nobody when only the lines for all fill it', () => {
    fill(1, 15, null);
    expect(refused(() => add(20, 'Use euros.')).message).toBe('The memory is full (3,000 of 3,000 characters). Delete something first.');
  });

  it('does not let a line through that is changed or moved to all AIs', () => {
    fill(1, 14, null);
    const { line } = add(20, long(100), 'grok');
    fill(21, 1, 'claude');
    expect(refused(() => add(20, line.text, null, { basedOn: line.updatedAt })).message).toContain('for Claude is full (3,000');
    expect(refused(() => add(20, line.text, 'claude', { basedOn: line.updatedAt })).message).toContain('for Claude is full (3,000');
    expect(add(20, long(200), 'grok', { basedOn: line.updatedAt }).line.text).toHaveLength(200);
  });

  it('can always be made smaller, also when there is more than fits today', () => {
    for (let n = 1; n <= 20; n += 1) {
      db.run(
        `INSERT INTO memory_lines (id, text, came_from, created_at, updated_at) VALUES (?, ?, 'written', ?, ?)`,
        id(n), long(), now, now,
      );
    }
    expect(add(1, 'Keep it short.', null, { basedOn: now }).line.text).toBe('Keep it short.');
    expect(refused(() => add(2, `${long(199)}!`, null, { basedOn: now - 1 })).status).toBe(409);
    expect(refused(() => add(30, 'Use euros.')).status).toBe(422);
  });
});

describe('a suggestion', () => {
  beforeEach(() => memory.setSuggests(true));

  it('waits for the owner, and is remembered with a yes', () => {
    const one = suggestion('from now on use euros');
    expect(memory.view().waiting).toEqual([
      { id: one.id, runId: one.run.id, threadId: one.thread.id, threadTitle: 'Menu prices', agent: null, text: 'from now on use euros', createdAt: now },
    ]);
    const said = answer(one, { act: 'yes' });
    expect(said).toMatchObject({
      state: 'yes',
      line: { id: one.id, text: 'from now on use euros', agent: null, cameFrom: 'suggested', threadId: one.thread.id, messageId: one.message.id },
    });
    expect(memory.view()).toMatchObject({ waiting: [], lines: [said.line] });
    expect(memory.answer(one.id, { act: 'yes' }).threadId).toBe(one.thread.id);
  });

  it('can be changed before the yes, and then passes what every new line has to pass', () => {
    const one = suggestion('Grok, always keep it short', 'grok');
    expect(refused(() => answer(one, { act: 'yes', text: 'x'.repeat(201) })).status).toBe(422);
    expect(refused(() => answer(one, { act: 'yes', text: '  ' })).status).toBe(422);
    add(1, 'Keep it short.');
    expect(refused(() => answer(one, { act: 'yes', text: 'keep it short.' })).message).toBe('This is remembered already.');
    for (let n = 2; n <= 16; n += 1) add(n, long(199), 'claude');
    expect(refused(() => answer(one, { act: 'yes', text: long(200), agent: null })).message).toContain('for Claude is full');
    expect(memory.view().waiting).toHaveLength(1);
    expect(answer(one, { act: 'yes', text: ' Always  short. ', agent: 'codex' }).line).toMatchObject({ text: 'Always short.', agent: 'codex' });
  });

  it('is answered once: the first answer counts on every device', () => {
    const one = suggestion('Use euros.');
    const yes = answer(one, { act: 'yes' });
    expect(answer(one, { act: 'no' })).toEqual(yes);
    expect(memory.view().refused).toBe(0);
    memory.remove(one.id);
    expect(answer(one, { act: 'yes' })).toEqual({ state: 'yes' });
    expect(texts()).toEqual([]);
    const other = suggestion('Prices with tax.');
    answer(other, { act: 'no' });
    expect(answer(other, { act: 'yes' })).toEqual({ state: 'no' });
    expect(refused(() => memory.answer('never-was-there', { act: 'yes' })).status).toBe(404);
  });

  it('never comes back after a no, and only a digest of it is kept', () => {
    answer(suggestion('Use “euros” from now on.'), { act: 'no' });
    expect(suggestion('use "euros"  from NOW on.').isNew).toBe(false);
    expect(memory.view().refused).toBe(1);
    expect(JSON.stringify(db.all('SELECT * FROM memory_refusals'))).not.toContain('euros');
    memory.forgetRefusals();
    expect(memory.view().refused).toBe(0);
    expect(suggestion('Use “euros” from now on.').isNew).toBe(true);
  });

  it('does not come for what is remembered or waits already', () => {
    add(1, 'Use euros.');
    add(2, 'Keep it short.', 'grok');
    expect(suggestion('use euros.', 'grok').isNew).toBe(false);
    expect(suggestion('keep it short.', 'grok').isNew).toBe(false);
    expect(suggestion('Keep it short.').isNew).toBe(true);
    expect(suggestion('Keep it short.').isNew).toBe(false);
  });

  it('stops after three noes in a row, and an undo of the third goes on', () => {
    expect(answer(suggestion('One of them.'), { act: 'no' })).toEqual({ state: 'no' });
    expect(answer(suggestion('Two of them.'), { act: 'yes' }).state).toBe('yes');
    now += DAY + MINUTE;
    const [first, second, third] = ['Three of them.', 'Four of them.', 'Five of them.'].map((text) => suggestion(text));
    expect(answer(first!, { act: 'no' })).toEqual({ state: 'no' });
    expect(answer(second!, { act: 'no' })).toEqual({ state: 'no' });
    expect(answer(third!, { act: 'no' })).toEqual({ state: 'no', stopped: true });
    expect(memory.view()).toMatchObject({ suggests: false, refused: 4 });
    expect(answer(third!, { act: 'back' })).toEqual({ state: 'waiting' });
    expect(memory.view()).toMatchObject({ suggests: true, refused: 3, waiting: [{ text: 'Five of them.' }] });
    expect(answer(third!, { act: 'no' })).toEqual({ state: 'no', stopped: true });
    // The owner switches it on again, and three new noes are needed.
    memory.setSuggests(true);
    now += DAY + MINUTE;
    expect(answer(suggestion('Six of them.'), { act: 'no' })).toEqual({ state: 'no' });
  });

  it('stays off when the owner switched it off, also after an undo', () => {
    const three = ['One of them.', 'Two of them.', 'Three of them.'].map((text) => suggestion(text));
    memory.setSuggests(false);
    for (const one of three) expect(answer(one, { act: 'no' })).toEqual({ state: 'no' });
    expect(answer(three[2]!, { act: 'back' })).toEqual({ state: 'waiting' });
    expect(memory.view()).toMatchObject({ suggests: false, refused: 2 });
    // Switched on again, it takes three new noes.
    memory.setSuggests(true);
    expect(answer(three[2]!, { act: 'no' })).toEqual({ state: 'no' });
  });

  it('does not take back a yes whose words were changed since', () => {
    const one = suggestion('Use euros.');
    const { line } = answer(one, { act: 'yes' });
    now += MINUTE;
    memory.save(one.id, { text: 'Use euros, and dollars for Ann.', agent: null, basedOn: line!.updatedAt });
    expect(refused(() => answer(one, { act: 'back' }))).toMatchObject({ status: 409 });
    expect(memory.view()).toMatchObject({ lines: [{ text: 'Use euros, and dollars for Ann.' }], waiting: [] });
  });

  it('can be taken back for an hour, whatever the answer was', () => {
    const one = suggestion('Use euros.');
    answer(one, { act: 'yes' });
    now += 59 * MINUTE;
    expect(answer(one, { act: 'back' })).toEqual({ state: 'waiting' });
    expect(memory.view()).toMatchObject({ lines: [], waiting: [{ id: one.id, text: 'Use euros.' }] });
    expect(answer(one, { act: 'back' })).toEqual({ state: 'waiting' });
    answer(one, { act: 'no' });
    now += 60 * MINUTE;
    expect(refused(() => answer(one, { act: 'back' })).status).toBe(409);
    expect(memory.view()).toMatchObject({ waiting: [], refused: 1 });
  });

  it('goes with its conversation', () => {
    const one = suggestion('Use euros.');
    repo.deleteThread(one.thread.id);
    expect(memory.view().waiting).toEqual([]);
    expect(refused(() => answer(one, { act: 'yes' })).status).toBe(404);
  });

  it('comes at most three times a day, and while at most five wait', () => {
    expect(['a b c d', 'b c d e', 'c d e f', 'd e f g'].map((text) => suggestion(text).isNew)).toEqual([true, true, true, false]);
    expect(memory.maySuggest()).toBe(false);
    now += DAY;
    expect(memory.maySuggest()).toBe(true);
    expect(['e f g h', 'f g h i', 'g h i j'].map((text) => suggestion(text).isNew)).toEqual([true, true, false]);
    now += DAY;
    expect(memory.maySuggest()).toBe(false);
    answer({ id: memory.view().waiting[0]!.id }, { act: 'yes' });
    expect(memory.maySuggest()).toBe(true);
    memory.setSuggests(false);
    expect(suggestion('g h i j').isNew).toBe(false);
  });

  it('is let go after 14 days, and its words an hour after the answer', () => {
    const [waits, taken] = [suggestion('Use euros.'), suggestion('Prices with tax.')];
    answer(taken, { act: 'no' });
    const words = () => db.all<{ text: string }>('SELECT text FROM memory_suggestions ORDER BY created_at, rowid').map(({ text }) => text);
    now += 59 * MINUTE;
    memory.tidy();
    expect(words()).toEqual(['Use euros.', 'Prices with tax.']);
    now += MINUTE;
    memory.tidy();
    expect(words()).toEqual(['Use euros.', '']);
    now += DAY;
    memory.tidy();
    expect(words()).toEqual(['Use euros.']);
    now = db.get<{ at: number }>('SELECT created_at AS at FROM memory_suggestions')!.at + 14 * DAY;
    // Also before it is tidied up.
    expect(memory.view().waiting).toEqual([]);
    memory.tidy();
    expect(words()).toEqual([]);
    expect(refused(() => answer(waits, { act: 'yes' })).status).toBe(404);
  });
});

describe('forgetting', () => {
  it('forgets every line and what waits, and keeps the switch and the noes', () => {
    memory.setSuggests(true);
    add(1, 'Keep it short.');
    const [taken, no, waits] = [suggestion('Use euros.'), suggestion('Prices with tax.'), suggestion('Closed on Mondays.')];
    answer(taken, { act: 'yes' });
    answer(no, { act: 'no' });
    expect(memory.clear()).toEqual([waits.thread.id]);
    expect(memory.view()).toEqual({ lines: [], waiting: [], suggests: true, refused: 1 });
    expect(JSON.stringify(db.all('SELECT * FROM memory_suggestions'))).not.toMatch(/euros|tax|Mondays/);
    expect(refused(() => answer(taken, { act: 'back' })).status).toBe(409);
  });

  it('forgets what only one AI was told, when that AI is removed', () => {
    memory.setSuggests(true);
    add(1, 'Keep it short.');
    add(2, 'Use euros.', 'own:study00001');
    add(3, 'Prices with tax.', 'grok');
    suggestion('Study, always in German', 'own:study00001');
    expect(memory.countOnlyFor('own:study00001')).toBe(1);
    expect(memory.removeOnlyFor('own:study00001')).toBe(1);
    expect(texts()).toEqual(['Keep it short.', 'Prices with tax.']);
    expect(memory.view().waiting).toEqual([]);
  });
});
