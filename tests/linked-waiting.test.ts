import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { CLOUD, GARAGE, STUDY, addLinked, removeLinked, type LinkedInput } from './linked-harness.js';
import { setStates } from './linked-states.js';

/** A message that waits, when linked AIs could answer it or were asked for it. */

afterEach(closeAll);

const [STUDY_ID, CLOUD_ID] = [STUDY.id!, CLOUD.id!];
type Server = Awaited<ReturnType<typeof bootEngine>>;

/** With an answer that is being written until `finish` is called, and a message left behind it. */
async function leave(linked: LinkedInput[], message: Record<string, unknown>, opts: { onlyLinked?: boolean } = {}) {
  const t = await bootEngine({ linked, ...opts });
  const { id } = t.thread();
  let finish = () => {};
  const held = new Promise<void>((resolve) => (finish = resolve));
  t.h.before = ({ prompt }) => (prompt.includes('FIRST') && !prompt.includes('LATER') ? held : undefined);
  const first = await t.start(id, 'parallel', { content: 'FIRST', selectedAgents: [opts.onlyLinked ? STUDY_ID : 'claude'] });
  const body = { id: 'wait-1', content: 'LATER', quality: 'fast', waitsFor: 'answer', ...message };
  const { status } = await t.api(`/api/threads/${id}/waiting`, 'POST', body);
  expect(status).toBe(202);
  const shown = async () => (await t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${id}/waiting`)).body.waiting;
  return {
    t,
    finish: async () => {
      finish();
      await t.finish(first.id);
    },
    sent: () => t.waitFor(() => t.server.repo.getRunByIdempotencyKey(id, 'wait-1'), 'the message to be sent'),
    /** What the line says as soon as it says something new. */
    line: async (isNews: (line: WaitingMessage) => boolean) => {
      for (let i = 0; i < 400; i += 1) {
        const waiting = await shown();
        if (waiting && isNews(waiting)) return waiting;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('The line stayed as it was.');
    },
  };
}

const limit = (t: Server, agents: readonly ProviderId[]) => {
  for (const agent of agents) t.server.adapters.getCircuitBreaker().recordQuotaCap(agent, Date.now() + 60_000, { mode: 'mock' });
};
const FOUR = ['antigravity', 'claude', 'grok', 'codex'] as const;
const byChoice = (...selectedAgents: ProviderId[]) => ({ routing: 'manual', mode: 'parallel', selectedAgents });

describe('a message for anybody', () => {
  it('goes to an own computer while all of the four are at their limits', async () => {
    const { t, finish, sent } = await leave([CLOUD, STUDY], { routing: 'auto' });
    limit(t, FOUR);
    await finish();
    expect((await sent()).selectedAgents).toEqual([STUDY_ID]);
  });

  it.each([
    ['a company', [CLOUD]],
    ['one that only the owner chooses', [GARAGE, { ...STUDY, byItself: false }]],
  ])('waits for one of the four when only %s is there', async (_, linked) => {
    const { t, finish, line } = await leave(linked, { routing: 'auto' });
    limit(t, FOUR);
    await finish();
    expect((await line(({ agents }) => agents.length > 0)).agents).toEqual(['antigravity']);
    expect(t.calls.filter(({ prompt }) => prompt.includes('LATER'))).toEqual([]);
  });

  it('waits when that computer does not answer or cannot look at the picture', async () => {
    const { t, finish, line } = await leave([STUDY], { routing: 'auto' });
    limit(t, FOUR);
    setStates(t.server.adapters, { [STUDY_ID]: 'away' });
    await finish();
    expect((await line(({ agents }) => agents.length > 0)).agents).toEqual(['antigravity']);

    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const attachments = [{ filename: 'a.png', mimeType: 'image/png', sizeBytes: 70, dataBase64: pixel }];
    const other = await leave([STUDY], { routing: 'auto', attachments });
    limit(other.t, FOUR);
    await other.finish();
    expect((await other.line(({ agents }) => agents.length > 0)).agents).toEqual(['antigravity']);
  });

  it('is kept when only a company could answer it, and says why', async () => {
    const { t, finish, line } = await leave([STUDY, CLOUD], { routing: 'auto' }, { onlyLinked: true });
    setStates(t.server.adapters, { [STUDY_ID]: 'off' });
    await finish();
    expect((await line(({ problem }) => problem !== null)).problem).toBe(
      'Cloud Example may cost money, so the app does not ask it by itself.',
    );
  });
});

describe('a message for a linked AI', () => {
  it.each([
    ['by choice', byChoice(STUDY_ID)],
    ['by name', { content: '@study LATER' }],
  ])('is sent to it %s, also when all of the four are at their limits', async (_, message) => {
    const { t, finish, sent } = await leave([STUDY], message);
    limit(t, FOUR);
    setStates(t.server.adapters, { [STUDY_ID]: 'away' });
    await finish();
    expect((await sent()).selectedAgents).toEqual([STUDY_ID]);
  });

  it('is sent to a company that the owner chose', async () => {
    const { finish, sent } = await leave([CLOUD], byChoice(CLOUD_ID));
    await finish();
    expect((await sent()).selectedAgents).toEqual([CLOUD_ID]);
  });

  it.each([
    ['off', 'Study is switched off.'],
    ['key', 'Study needs a new key.'],
    ['no_credit', 'Study has no credit left.'],
  ] as const)('is kept while it is %s, and nobody else is asked', async (state, words) => {
    const { t, finish, line } = await leave([STUDY], byChoice(STUDY_ID));
    setStates(t.server.adapters, { [STUDY_ID]: state });
    await finish();
    expect((await line(({ problem }) => problem !== null)).problem).toBe(words);
    expect(t.calls.filter(({ prompt }) => prompt.includes('LATER'))).toEqual([]);
  });

  it('is kept when it was removed, also when others were asked beside it', async () => {
    const { t, finish, line } = await leave([STUDY], byChoice('claude', STUDY_ID));
    removeLinked(t.server.repo.db, STUDY_ID);
    await finish();
    expect((await line(({ problem }) => problem !== null)).problem).toBe('Study is not linked any more. Nobody was asked.');
  });

  it('never waits for one without credit, because nobody knows when there is some again', async () => {
    const { t, finish, line } = await leave([STUDY, CLOUD], { ...byChoice(CLOUD_ID), waitsFor: 'agents', agents: [CLOUD_ID] });
    setStates(t.server.adapters, { [CLOUD_ID]: 'no_credit' });
    await finish();
    const { problem, agents } = await line((one) => one.problem !== null);
    expect([problem, agents]).toEqual(['Cloud Example has no credit left.', []]);
  });

  it('is kept when it costs money only since then', async () => {
    const { t, finish, line } = await leave([], byChoice('claude', 'grok'));
    addLinked(t.server.repo.db, CLOUD);
    t.server.repo.db.run(
      `UPDATE waiting_messages SET input_json = json_set(input_json, '$.selectedAgents', json(?))`,
      JSON.stringify([CLOUD_ID]),
    );
    await finish();
    expect((await line((one) => one.problem !== null)).problem).toBe('Cloud Example would cost money now.');
  });
});
