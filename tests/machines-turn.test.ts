import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MACHINE_LIMITS } from '../src/shared/machines.js';
import { until } from './machines-holding.js';
import { working } from './machines-working.js';

/** What the calls of one answer come to, whoever makes them. */

describe('one call', () => {
  it('is a step with its beginning and its end, and its whole time counts as waiting', async () => {
    const t = await working();
    expect(await t.call({ command: 'echo hello', why: 'Saying hello\nand more' })).toEqual({ text: expect.stringMatching(/^Ended with 0 after \d+ s\.\nhello\n$/), isError: false });
    expect(t.told.map(({ state, why }) => [state, why])).toEqual([['running', 'Saying hello'], ['done', 'Saying hello']]);
    expect(t.steps()).toMatchObject([{ agent: 'claude', command: 'echo hello', state: 'done', exitCode: 0, tail: 'hello\n' }]);
    expect(t.waits).toEqual({ begun: 1, ended: 1, sent: 1 });
    expect(t.holder.using()).toMatchObject({ why: 'Saying hello' });
    await t.call({ command: 'echo no >&2; exit 3', why: '' });
    expect(t.steps()[1]).toMatchObject({ state: 'failed', exitCode: 3, tail: 'no\n' });
  });

  it('that makes no sense does nothing, and says what is wrong', async () => {
    const t = await working();
    expect(await t.call({ why: 'Nothing' })).toMatchObject({ text: expect.stringMatching(/^Nothing was done\. command: /), isError: true });
    expect(await t.call({}, { tool: 'read_file' })).toEqual({ text: 'There is no such tool.', isError: true });
    expect(t.steps()).toEqual([]);
    expect(t.waits).toEqual({ begun: 2, ended: 2, sent: 0 });
  });

  it('ends its command when nobody waits for it any more', async () => {
    const t = await working();
    const nobody = new AbortController();
    const call = t.call({ command: 'while true; do date +%s%N > tick; sleep 0.05; done', why: '', wait: 60 }, { signal: nobody.signal });
    const tick = path.join(t.woken.folders.work, 'tick');
    await until(() => fs.existsSync(tick));
    nobody.abort();
    expect(await call).toMatchObject({ isError: true });
    expect(t.steps()).toMatchObject([{ state: 'stopped' }]);
    const last = fs.readFileSync(tick, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.readFileSync(tick, 'utf8')).toBe(last);
  });

  it('is refused in the words of the workspace, which stay with the step', async () => {
    const t = await working();
    for (let i = 0; i < MACHINE_LIMITS.jobsAtOnce; i += 1) await t.call({ command: 'sleep 60', why: '', wait: 0 });
    const words = '4 jobs are running already. Wait for one of them or stop it.';
    expect(await t.call({ command: 'echo one more', why: '' })).toEqual({ text: words, isError: true });
    expect(t.steps().at(-1)).toMatchObject({ state: 'failed', tail: words });
    await t.turn.close();
    expect(t.steps().map(({ state }) => state)).toEqual(['stopped', 'stopped', 'stopped', 'stopped', 'failed']);
  });

  it('says that the workspace is gone, and has it switched off', async () => {
    const t = await working();
    const call = t.call({ command: 'sleep 60', why: '', wait: 60 });
    await until(() => t.steps().length === 1);
    await t.place.off(t.store.get(t.hold.machineId)!.ref!);
    expect(await call).toEqual({ text: 'The workspace does not answer any more.', isError: true });
    expect(t.steps()).toMatchObject([{ state: 'unknown' }]);
    expect(t.stopped).toEqual(['away']);
  });
});

describe('an answer', () => {
  it('has so many steps and no more, whatever comes of them', async () => {
    const t = await working();
    for (let i = 0; i < MACHINE_LIMITS.steps; i += 1) await t.call({});
    expect(await t.call({ command: 'echo one', why: '' })).toEqual({ text: 'This answer has used all of its 200 steps. Say what is done and what is left.', isError: true });
    expect(t.steps()).toEqual([]);
  });

  it('has its time from the first step on, and ends the workspace after that', async () => {
    const t = await working({ answerMs: 80 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(t.stopped).toEqual([]);
    await t.call({ command: 'echo one', why: '' });
    await until(() => t.stopped.length > 0);
    expect(t.stopped).toEqual(['time']);
  });

  it('leaves no clock running, and does nothing after its end', async () => {
    const t = await working({ answerMs: 150 });
    await t.call({ command: 'echo one', why: '' });
    await t.turn.close();
    expect(await t.call({ command: 'echo late', why: '' })).toEqual({ text: 'The workspace is switched off. Go on without it.', isError: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(t.stopped).toEqual([]);
    expect(t.steps()).toHaveLength(1);
  });
});
