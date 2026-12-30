import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LinkedLimits } from '../src/server/linked/asking.js';
import type { LinkedAi } from '../src/server/linked/types.js';
import type { AdapterEvent, AdapterTurnRequest } from '../src/shared/types.js';
import { KINDS, listenTo, openDesk, requestTo, type Desk, type Told } from './asking-harness.js';
import { removeLinked, type LinkedInput } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

let server: StandInChat;
let desk: Desk;
beforeEach(async () => {
  server = await startStandInChat({ answer: 'The sea is calm today. '.repeat(20) });
  desk = openDesk();
});
afterEach(async () => {
  desk.close();
  await server.close();
});

type Kind = keyof typeof KINDS;
const link = (kind: Kind, settings: LinkedInput['settings'] = {}): LinkedAi =>
  desk.link({ ...KINDS[kind], settings: { ...KINDS[kind].settings, ...settings } }, server.url + (kind === 'ollama' ? '' : '/v1')).ai;

/** Asks, and does `then` as soon as something happens. */
async function askUntil(ai: LinkedAi, when: (event: AdapterEvent) => boolean, then: () => void, o: { limits?: Partial<LinkedLimits>; request?: Partial<AdapterTurnRequest> } = {}): Promise<Told> {
  let isDone = false;
  return listenTo(desk.adapterOf(ai, o.limits ? { limits: o.limits } : {}).streamTurn(requestTo(ai, o.request)), (event) => {
    if (isDone || !when(event)) return;
    isDone = true;
    then();
  });
}
const isText = ({ type }: AdapterEvent): boolean => type === 'text_delta';
const isStage = (stage: string) => (event: AdapterEvent) => event.type === 'stage' && event.stage === stage;
const wasStopped = () => expect.poll(() => server.asked.at(-1)!.wasStopped).toBe(true);

describe('the owner stops', () => {
  /** `afterMs`: a little later, so that the server has the question. */
  const stopAt = async (kind: Kind, when: (event: AdapterEvent) => boolean, afterMs = 0): Promise<Told> => {
    const stop = new AbortController();
    const began = Date.now();
    const then = () => (afterMs ? void setTimeout(() => stop.abort(), afterMs) : stop.abort());
    const told = await askUntil(link(kind), when, then, { request: { signal: stop.signal } });
    expect(told.error).toMatchObject({ code: 'RUN_ABORTED', retryable: false });
    expect(Date.now() - began).toBeLessThan(1_500);
    return told;
  };

  it('while a model is being loaded', async () => {
    server.habit = 'slow-load';
    server.loadMs = 2_000;
    expect((await stopAt('ollama', isStage('loading'), 150)).stages).toEqual(['loading']);
    await wasStopped();
    expect(server.questions()).toEqual([]);
  });

  it.each(['ollama', 'program', 'company'] as const)('while it reads: %s', async (kind) => {
    server.habit = 'slow-read';
    server.readMs = 2_000;
    server.loaded.add('small:8b');
    expect((await stopAt(kind, isStage('reading'), 150)).text).toBe('');
    expect(server.questions()).toHaveLength(1);
    await wasStopped();
  });

  it.each(['ollama', 'program', 'company'] as const)('in the middle of the answer, which stays: %s', async (kind) => {
    server.pieceMs = 15;
    const told = await stopAt(kind, isText);
    expect(told.text).toMatch(/^The sea/);
    await wasStopped();
    if (kind === 'company') expect(told.costUsd).toBeGreaterThan(0);
  });

  it('while it waits to ask again', async () => {
    server.habit = 'busy';
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 150);
    const ai = link('company');
    const told = await listenTo(desk.adapterOf(ai, { limits: { pausesMs: [5_000] } }).streamTurn(requestTo(ai, { signal: stop.signal })));
    expect(told.error).toMatchObject({ code: 'RUN_ABORTED' });
    expect(server.questions()).toHaveLength(1);
  });

  it('before anything was sent, or by not listening any more', async () => {
    const ai = link('company');
    const told = await listenTo(desk.adapterOf(ai).streamTurn(requestTo(ai, { signal: AbortSignal.abort() })));
    expect(told.error).toMatchObject({ code: 'RUN_ABORTED' });
    expect(server.asked).toEqual([]);
    server.pieceMs = 15;
    for await (const event of desk.adapterOf(ai).streamTurn(requestTo(ai))) if (isText(event)) break;
    await wasStopped();
  });
});

describe('something changes on the Mac while it answers', () => {
  const changes: Array<[string, RegExp, (ai: LinkedAi) => void]> = [
    ['switched off', /^Study was switched off, so its answer stops here\.$/, (ai) => void desk.db.run('UPDATE linked_ais SET is_on = 0 WHERE id = ?', ai.id)],
    ['removed', /was changed or removed/, (ai) => removeLinked(desk.db, ai.id)],
    ['without its file', /was changed or removed/, (ai) => desk.permits.remove(ai.id)],
    [
      'at another address',
      /was changed or removed/,
      (ai) => {
        desk.db.run('UPDATE linked_ais SET address = ? WHERE id = ?', 'http://127.0.0.1:11435', ai.id);
        desk.permits.write(ai.id, { address: 'http://127.0.0.1:11435', place: 'this-mac' });
      },
    ],
  ];
  it.each(changes)('and it is %s', async (_what, words, change) => {
    server.pieceMs = 20;
    const ai = link('ollama');
    const told = await askUntil(ai, isText, () => change(ai));
    expect(told.error).toMatchObject({ code: 'ACCESS_LOWERED', message: expect.stringMatching(words) });
    expect(told.text).toMatch(/^The sea/);
    expect(told.text.length).toBeLessThan(460);
    await wasStopped();
  });

  it('but goes on when only its name or its key is another one', async () => {
    server.pieceMs = 5;
    const ai = link('company');
    const told = await askUntil(ai, isText, () => {
      desk.db.run('UPDATE linked_ais SET name = ? WHERE id = ?', 'New Name', ai.id);
      desk.permits.write(ai.id, { address: ai.address!, place: 'company', key: 'another-key-123' });
    });
    expect(told.done?.fullText).toHaveLength(460);
  });

  it('is asked nothing once it is off, or its file is gone', async () => {
    const ai = link('ollama');
    const ask = () => listenTo(desk.adapterOf(ai).streamTurn(requestTo(ai)));
    desk.permits.remove(ai.id);
    expect((await ask()).events).toEqual([{ type: 'error', code: 'AI_NOT_LINKED', message: 'Study is not linked here.', retryable: false }]);
    desk.db.run('UPDATE linked_ais SET is_on = 0 WHERE id = ?', ai.id);
    expect((await ask()).error).toMatchObject({ code: 'AI_NOT_LINKED', message: 'Study is switched off.' });
    expect(server.asked).toEqual([]);
  });
});

describe('patience has an end', () => {
  it('while a model is being loaded', async () => {
    server.habit = 'slow-load';
    server.loadMs = 5_000;
    const told = await askUntil(link('ollama'), () => false, () => {}, { limits: { loadMs: 150 } });
    expect(told.error).toMatchObject({ code: 'CLI_TIMEOUT_STALL', message: 'The model was not loaded after 10 minutes. Try a smaller one.' });
    await wasStopped();
  });

  it.each(['ollama', 'program'] as const)('at home until the first word, whatever signs of life come before: %s', async (kind) => {
    server.habit = 'slow-read';
    server.readMs = 5_000;
    const told = await askUntil(link(kind), () => false, () => {}, { limits: { firstWordMs: 200 } });
    const { code, message } = told.error!;
    expect([code, message]).toEqual(['CLI_TIMEOUT_STALL', expect.stringMatching(/Try again\. It goes on where it stopped\.$/)]);
    await wasStopped();
  });

  it('and longer where a computer is known to read slowly', async () => {
    server.habit = 'slow-read';
    server.readMs = 500;
    server.loaded.add('small:8b');
    // About 7 tokens at 10 in a second, twice.
    const told = await askUntil(link('ollama', { speed: { reads: 10, writes: 5 } }), () => false, () => {}, { limits: { firstWordMs: 200 } });
    expect(told.error).toBeUndefined();
  });

  it('with silence: at once at a company, and at home from the first word on', async () => {
    server.habit = 'slow-read';
    server.readMs = 1_000;
    const quick = { request: { stallTimeoutMs: 200 } };
    // Signs of life keep the other one going.
    expect((await askUntil(link('company'), () => false, () => {}, quick)).error).toBeUndefined();
    server.habit = 'slow-load';
    server.pieceMs = 600;
    for (const kind of ['company', 'ollama'] as const) {
      const other = { ...KINDS[kind], id: undefined, name: `Other ${kind}` } as LinkedInput;
      delete other.id;
      const { ai } = desk.link(other, server.url + (kind === 'ollama' ? '' : '/v1'));
      const told = await askUntil(ai, () => false, () => {}, quick);
      expect(told.error, kind).toMatchObject({ code: 'CLI_TIMEOUT_STALL', message: expect.stringContaining('sent nothing for') });
    }
  });

  it('with a company that takes the question and then says nothing at all', async () => {
    server.habit = 'slow-load';
    server.loadMs = 5_000;
    const told = await askUntil(link('company'), () => false, () => {}, { request: { stallTimeoutMs: 200 } });
    expect(told.error).toMatchObject({ code: 'CLI_TIMEOUT_STALL', message: expect.stringContaining('sent nothing for') });
    expect(told.costUsd).toBeGreaterThan(0);
    await wasStopped();
  });

  it('with the whole answer', async () => {
    server.pieceMs = 30;
    const slow = { limits: { answerMs: 300 }, request: { wallTimeoutMs: 300 } };
    const told = await askUntil(link('company'), () => false, () => {}, slow);
    expect(told.error).toMatchObject({ code: 'CLI_TIMEOUT_WALL', retryable: false });
    expect(told.text).toMatch(/^The sea/);
    // The longer one of both counts at home.
    const home = await askUntil(link('ollama'), () => false, () => {}, { limits: { answerMs: 5_000 }, request: { wallTimeoutMs: 300 } });
    expect(home.done?.fullText).toHaveLength(460);
  });

  it.each(['ollama', 'program', 'company'] as const)('but not with a computer that slept in between: %s', async (kind) => {
    server.pieceMs = 20;
    // Nothing of this program runs for a while, and all of its clocks ring at once when it goes on.
    const sleep = () => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_600);
    const quick = { limits: { sleptMs: 200, answerMs: 1_200 }, request: { stallTimeoutMs: 1_000, wallTimeoutMs: 1_200 } };
    server.answer = 'The sea is calm today.';
    const ai = link(kind);
    const told = await askUntil(ai, isText, sleep, quick);
    expect([told.error, told.done?.fullText]).toEqual([undefined, server.answer]);
    // Whoever says nothing afterwards either is not waited for much longer.
    const silent = await askUntil(ai, isText, () => ((server.pieceMs = 5_000), sleep()), quick);
    expect(silent.error).toMatchObject({ code: 'CLI_TIMEOUT_STALL' });
  });
});
