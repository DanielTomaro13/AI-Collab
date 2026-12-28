import { afterEach, describe, expect, it } from 'vitest';
import { titleFromQuestion } from '../src/server/orchestrator/thread-titles.js';
import type { ProviderId } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** What a conversation is called before, while and after its first question is answered. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const QUESTION = 'How do I plan a party for twenty neighbours?';
const NAMED = 'How do I plan a party';
const untitled = (t: Engine) => t.thread({ title: undefined }).id;
const titleOf = (t: Engine, id: string) => t.server.repo.getThread(id)!.title;
const ask = (t: Engine, id: string, content = QUESTION, body: object = {}) =>
  t.start(id, 'parallel', { content, selectedAgents: ['claude'], ...body });

function titles(t: Engine, answer: string | null): () => number {
  let asked = 0;
  t.h.script = ({ system }) => {
    if (!/title for/i.test(system)) return undefined;
    asked += 1;
    return answer ?? '';
  };
  return () => asked;
}

describe('the title of a conversation', () => {
  it('is the first words of the question at once, and a better one after the answer', async () => {
    const t = await bootEngine();
    titles(t, 'Street party plan');
    const id = untitled(t);
    expect(titleOf(t, id)).toBe('New Conversation');
    const run = await ask(t, id);
    expect(titleOf(t, id)).toBe(NAMED);
    await t.finish(run.id);
    await t.server.engine.waitForIdle();
    expect(titleOf(t, id)).toBe('Street party plan');
    const changes = t.server.repo.getEventsAfter(id, 0).filter((e) => e.type === 'thread.updated');
    expect(changes.map((e) => e.payload)).toEqual([NAMED, 'Street party plan'].map((title) => ({ threadId: id, title })));
  });

  it('makes nothing new to read when it comes after the answer', async () => {
    const t = await bootEngine();
    titles(t, 'Street party plan');
    const id = untitled(t);
    const unread = () => t.server.repo.listThreadSummaries().find((thread) => thread.id === id)!.unreadCount;
    await t.finish((await ask(t, id)).id);
    expect(unread()).toBeGreaterThan(0);
    const { seq } = t.server.repo.getEventsAfter(id, 0).findLast((e) => e.type === 'run.completed')!;
    t.server.repo.markRead(id, seq);
    await t.server.engine.waitForIdle();
    expect([titleOf(t, id), unread()]).toEqual(['Street party plan', 0]);
  });

  it('stays the question when the answer fails, and is improved once a later one is there', async () => {
    const t = await bootEngine();
    const asked = titles(t, 'Street party plan');
    const id = untitled(t);
    t.h.fail = () => true;
    await t.finish((await ask(t, id)).id);
    expect(titleOf(t, id)).toBe(NAMED);
    t.h.fail = () => false;
    await t.finish((await ask(t, id, 'And how much does it cost?')).id);
    await t.server.engine.waitForIdle();
    expect([titleOf(t, id), asked()]).toEqual(['Street party plan', 1]);
  });

  it('is asked for only once when nobody could think of a better one', async () => {
    const t = await bootEngine();
    const asked = titles(t, null);
    const id = untitled(t);
    for (const content of [QUESTION, 'And then?', 'And after that?']) {
      await t.finish((await ask(t, id, content)).id);
      await t.server.engine.waitForIdle();
    }
    expect([titleOf(t, id), asked()]).toEqual([NAMED, 1]);
  });

  it('is never changed when the owner chose it', async () => {
    const t = await bootEngine();
    const asked = titles(t, 'Street party plan');
    const own = t.thread({ title: 'My party' }).id;
    const same = t.thread({ title: NAMED }).id;
    for (const id of [own, same]) await t.finish((await ask(t, id)).id);
    expect(asked()).toBe(0);
    expect([own, same].map((id) => titleOf(t, id))).toEqual(['My party', NAMED]);
  });

  it.each(['Twenty guests', NAMED])('is not replaced when the owner writes %j meanwhile', async (title) => {
    const t = await bootEngine();
    titles(t, 'Street party plan');
    const id = untitled(t);
    const run = await ask(t, id);
    await t.api(`/api/threads/${id}`, 'PATCH', { title });
    await t.finish(run.id);
    await t.server.engine.waitForIdle();
    expect(titleOf(t, id)).toBe(title);
  });
});

describe('a first message that nobody could answer', () => {
  it('names the conversation until the next message in it gets through', async () => {
    const t = await bootEngine();
    titles(t, null);
    const breaker = t.server.adapters.getCircuitBreaker();
    const id = untitled(t);
    breaker.recordQuotaCap('claude', Date.now() + 60_000);
    await expect(ask(t, id)).rejects.toThrow('Claude is at its limit');
    expect(titleOf(t, id)).toBe(NAMED);

    await t.finish((await ask(t, id, 'Who sells tents?', { selectedAgents: ['grok' as ProviderId] })).id);
    expect(titleOf(t, id)).toBe('Who sells tents');
  });
});

describe('the words that become a title', () => {
  it.each([
    ['@claude why is the sky blue?', 'why is the sky blue'],
    ['@all', null],
    ['', null],
    ['```\ncode()\n```', null],
    ['My key is sk-ant-api03-' + 'a1B2c3D4'.repeat(12), null],
  ])('are taken from %j', (question, title) => {
    expect(titleFromQuestion(question)).toBe(title);
  });
});
