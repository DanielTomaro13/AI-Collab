import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProviderSemaphore, type Seat } from '../src/server/adapters/semaphore.js';
import type { LinkedId, ProviderId } from '../src/shared/types.js';
import { KINDS, openDesk, registryOf, type Desk } from './asking-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

const [A, B, C] = ['own:first00001', 'own:second0001', 'own:third00001'] as const satisfies LinkedId[];
const SERVER = 'http://127.0.0.1:11434';

describe('places', () => {
  /** Everybody waits in turn, and writes down when his turn comes. */
  function queue(semaphore = new ProviderSemaphore()) {
    const order: string[] = [];
    const releases = new Map<string, () => void>();
    const wait = (name: string, id: ProviderId, seat?: Seat, signal?: AbortSignal) =>
      semaphore.acquire(id, signal, undefined, seat).then((release) => {
        order.push(name);
        releases.set(name, release);
      });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const end = async (name: string) => {
      await settle();
      releases.get(name)!();
      await settle();
    };
    return { semaphore, order, wait, end };
  }
  const seat = (goesFirst = false): Seat => ({ key: SERVER, most: 1, goesFirst });

  it('are one at a server, whoever asks it, and two for an agent as ever', async () => {
    const { order, wait, end } = queue();
    void wait('a', A, seat());
    void wait('b', B, seat());
    void wait('c', C, { key: 'http://mini.local:8080', most: 1 });
    for (const name of ['claude 1', 'claude 2', 'claude 3']) void wait(name, 'claude');
    await end('c');
    expect(order).toEqual(['a', 'c', 'claude 1', 'claude 2']);
    await end('a');
    expect(order.at(-1)).toBe('b');
    await end('claude 1');
    expect(order.at(-1)).toBe('claude 3');
  });

  it('go to the owner before tasks at the same server, and nobody else has to wait for it', async () => {
    const { order, wait, end } = queue(new ProviderSemaphore({ maxGlobal: 2, maxPerProvider: 1 }));
    void wait('now', A, seat());
    void wait('codex now', 'codex');
    void wait('task 1', A, seat());
    void wait('codex next', 'codex');
    void wait('task 2', B, seat());
    void wait('owner', B, seat(true));
    void wait('owner again', A, seat(true));
    for (const name of ['now', 'codex now', 'owner', 'owner again', 'task 1']) await end(name);
    expect(order).toEqual(['now', 'codex now', 'owner', 'codex next', 'owner again', 'task 1', 'task 2']);
  });

  it('are free again after somebody gave up waiting, and nobody reads an address in the numbers', async () => {
    const { semaphore, order, wait, end } = queue();
    const stop = new AbortController();
    void wait('a', A, seat());
    const gaveUp = wait('b', B, seat(true), stop.signal).catch((error: Error) => error.message);
    void wait('c', C, seat());
    stop.abort();
    expect(await gaveUp).toMatch(/Aborted/);
    expect(semaphore.getStats()).toMatchObject({ globalActive: 1, globalQueued: 1, providers: { [A]: { active: 1 } } });
    expect(JSON.stringify(semaphore.getStats())).not.toContain('127.0.0.1');
    await end('a');
    expect(order).toEqual(['a', 'c']);
    await end('c');
    await end('c');
    expect(semaphore.getStats()).toMatchObject({ globalActive: 0, globalQueued: 0 });
  });
});

describe('questions to one server', () => {
  let server: StandInChat;
  let desk: Desk;
  beforeEach(async () => {
    server = await startStandInChat({ pieceMs: 40 });
    desk = openDesk();
  });
  afterEach(async () => {
    desk.close();
    await server.close();
  });

  it('go one after the other, also from two AIs on it, and those of the owner first', async () => {
    const { ask } = registryOf(desk);
    const study = desk.link(KINDS.ollama, server.url).ai;
    const other = desk.link({ ...KINDS.ollama, id: B, name: 'Other', settings: { ...KINDS.ollama.settings, models: { fast: 'tiny:1b', deep: 'tiny:1b' } } }, server.url).ai;
    const waited: string[] = [];
    const say = (ai: typeof study, prompt: string, goesFirst: boolean) =>
      ask(ai, { request: { prompt }, goesFirst, onQueue: (isWaiting) => waited.push(`${prompt} ${isWaiting ? 'waits' : 'goes on'}`) });
    const first = say(study, 'One', false);
    await expect.poll(() => server.questions().length, { interval: 5 }).toBe(1);
    const rest = [say(study, 'Task', false), say(other, 'Another task', false), say(other, 'Owner', true)];
    const all = await Promise.all([first, ...rest]);
    expect(all.map(({ text }) => text)).toEqual(Array(4).fill('The sea is calm today.'));
    expect(server.questions().map(({ question }) => question)).toEqual(['One', 'Owner', 'Task', 'Another task']);
    expect(server.mostAtOnce).toBe(1);
    expect(waited).toEqual(['Task waits', 'Another task waits', 'Owner waits', 'Owner goes on', 'Task goes on', 'Another task goes on']);
  });

  it('go two at a time to a company', async () => {
    const { ask } = registryOf(desk);
    const { ai } = desk.link(KINDS.company, `${server.url}/v1`, 'example-key-123');
    await Promise.all([1, 2, 3].map(() => ask(ai)));
    expect(server.mostAtOnce).toBe(2);
  });

  it('are not sent when whoever waited is stopped, or no longer wants an answer', async () => {
    const { ask } = registryOf(desk);
    const { ai } = desk.link(KINDS.ollama, server.url);
    const first = ask(ai);
    await expect.poll(() => server.questions().length, { interval: 5 }).toBe(1);
    const stop = new AbortController();
    const stopped = ask(ai, { request: { signal: stop.signal } });
    const late = ask(ai, { stillFits: () => false });
    stop.abort();
    expect((await stopped).events).toEqual([{ type: 'error', code: 'RUN_ABORTED', message: 'Stopped while waiting for Study.', retryable: false }]);
    expect((await late).events).toEqual([]);
    expect((await first).text).toBe('The sea is calm today.');
    expect((await ask(ai)).text).toBe('The sea is calm today.');
    expect(server.questions()).toHaveLength(2);
  });
});
