import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tryOut, type TryStep } from '../src/server/linked/adapter.js';
import { tokensOf } from '../src/server/linked/fit.js';
import { LinkedStore } from '../src/server/linked/store.js';
import type { LinkedAi, Permit } from '../src/server/linked/types.js';
import { KINDS, QUICK, openDesk, type Desk } from './asking-harness.js';
import type { LinkedInput } from './linked-harness.js';
import { startStandInChat, type StandInChat } from './stand-in-chat.js';

/** The test on the Mac, before an AI is switched on. */

const KEY = 'example-key-0123456789';
let server: StandInChat;
let desk: Desk;
beforeEach(async () => {
  server = await startStandInChat({ answer: 'ready' });
  desk = openDesk();
});
afterEach(async () => {
  desk.close();
  await server.close();
});

type Link = { ai: LinkedAi; permit: Permit };
const link = (kind: keyof typeof KINDS, more: LinkedInput = {}): Link =>
  desk.link({ ...KINDS[kind], ...more, settings: { ...KINDS[kind].settings, ...more.settings } }, server.url + (kind === 'ollama' ? '' : '/v1'), kind === 'company' ? KEY : undefined);

async function test(to: Link, signal = new AbortController().signal, on?: (step: TryStep) => void): Promise<TryStep[]> {
  const steps: TryStep[] = [];
  for await (const step of tryOut(to, { contextBudgetTokens: 24_000, limits: QUICK }, signal)) {
    steps.push(step);
    on?.(step);
  }
  return steps;
}

describe('the test of a new AI', () => {
  it('tells each step and how fast an own computer is, from a text of about 500 tokens', async () => {
    const steps = await test(link('ollama'));
    expect(steps.map(({ step }) => step)).toEqual(['loading', 'reading', 'writing', 'answered']);
    // By the clock of the server: everything in one second.
    const [asked] = server.questions();
    expect(steps.at(-1)).toMatchObject({ costUsd: 0, speed: { reads: Math.ceil(asked!.question.length / 4), writes: 2 } });
    expect(tokensOf(asked!.question)).toBeGreaterThan(420);
    expect(tokensOf(asked!.question)).toBeLessThan(700);
    expect(asked!.body).toMatchObject({ truncate: false, shift: false, think: false, options: { num_ctx: 16_384, num_predict: 300 } });
  });

  it('says nothing about the speed when the numbers of the server cannot be', async () => {
    const to = link('program');
    const speedWith = async (timings: object): Promise<unknown> => {
      const choices = [{ message: { role: 'assistant', content: 'Yes.' }, finish_reason: 'stop' }];
      server.refuses = ({ question }) => (question ? { status: 200, body: { choices, timings } } : null);
      return (await test(to)).at(-1)!.speed;
    };
    const usual = { prompt_n: 500, prompt_ms: 1_000, predicted_n: 20, predicted_ms: 1_000 };
    expect(await speedWith(usual)).toEqual({ reads: 500, writes: 20 });
    for (const odd of [{ prompt_n: 0 }, { predicted_n: 0 }, { prompt_ms: 1e-310 }, { predicted_ms: 1e300 }]) {
      expect(await speedWith({ ...usual, ...odd }), JSON.stringify(odd)).toBeUndefined();
    }
  });

  it('sends another letter each time, because nobody reads again what he still knows', async () => {
    const to = link('program');
    await test(to);
    await test(to);
    const [one, other] = server.questions().map(({ question }) => question.slice(0, 20));
    expect(one).not.toBe(other);
  });

  it('asks a company for one word, once for each of its models, and says what that cost', async () => {
    const steps = await test(link('company'));
    expect(steps.map(({ step, costUsd }) => [step, costUsd === undefined])).toEqual([
      ['reading', true],
      ['writing', true],
      ['reading', true],
      ['writing', true],
      ['answered', false],
    ]);
    expect(steps.at(-1)!.costUsd).toBeGreaterThan(0);
    expect(server.questions().map(({ body, question }) => [body.model, question, body.max_tokens])).toEqual([
      ['small:8b', 'Answer with the one word: ready', 1_000],
      ['tiny:1b', 'Answer with the one word: ready', 1_000],
    ]);
  });

  it('works before it is switched on, with a key that is in no file yet, and writes nothing down', async () => {
    const { ai, permit } = link('company', { isOn: false });
    desk.permits.write(ai.id, { ...permit, key: 'another-key-987' });
    server.key = KEY;
    server.countsTimes = 3;
    const before = JSON.stringify(new LinkedStore(desk.db).all());
    expect((await test({ ai, permit })).at(-1)).toMatchObject({ step: 'answered' });
    expect(JSON.stringify(new LinkedStore(desk.db).all())).toBe(before);
  });

  it('is passed by a model that only thinks in so little room, but not by one that says nothing', async () => {
    server.habit = 'only-thinks';
    expect((await test(link('ollama'))).at(-1)).toMatchObject({ step: 'answered' });
    server.habit = null;
    server.answer = '';
    expect((await test(link('program'))).at(-1)).toMatchObject({ step: 'failed', words: 'Garage gave no answer.' });
  });

  it('says in plain words what failed, at which model, and what it cost until then', async () => {
    server.key = 'another-key-987';
    const to = link('company');
    expect(await test(to)).toEqual([
      { step: 'reading' },
      { step: 'failed', words: 'Cloud Example did not accept the key. Enter a new one on your Mac: npm run ais', costUsd: 0 },
    ]);
    server.key = null;
    server.models = ['small:8b'];
    const last = (await test(to)).at(-1)!;
    expect(last).toMatchObject({ step: 'failed', words: 'With the model for Deep: The model tiny:1b is not there any more. Choose another one on your Mac.' });
    expect(last.costUsd).toBeGreaterThan(0);
  });

  it('ends at once when the owner closes the page', async () => {
    server.habit = 'slow-read';
    server.readMs = 3_000;
    const stop = new AbortController();
    const began = Date.now();
    const steps = await test(link('program'), stop.signal, () => setTimeout(() => stop.abort(), 100));
    expect(steps.at(-1)).toMatchObject({ step: 'failed', words: 'Garage was stopped.' });
    expect(Date.now() - began).toBeLessThan(1_500);
    await expect.poll(() => server.asked.at(-1)!.wasStopped).toBe(true);
  });
});
