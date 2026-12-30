import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '../src/shared/types.js';
import { bootEngine, closeAll, type Call } from './engine-harness.js';

const roots: string[] = [];
afterEach(async () => {
  await closeAll();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Engine = Awaited<ReturnType<typeof bootEngine>>;
const step = (agentId: ProviderId, role: string) => ({ agentId, role });
function newRoot(): string {
  roots.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-relay-'))));
  return roots.at(-1)!;
}
const stepOf = (call: Call) => Number(/Step (\d)/.exec(call.system)?.[1]);
/** What the newest relay step was given: number and text of each step before it. */
const given = (t: Engine) =>
  [...t.of('relay').at(-1)!.prompt.matchAll(/<prior_step index="(\d)"[^>]*>\s*(\w+)/g)].map(([, index, text]) => `${index} ${text}`);

/** Each step writes its number, and the ones in `broken` fail. */
function numbered(t: Engine, broken: number[] = []): void {
  t.h.script = (call) => (call.phase === 'relay' ? `TEXT_${stepOf(call)}` : undefined);
  t.h.fail = (call) => call.phase === 'relay' && broken.includes(stepOf(call));
}

async function restarted(t: Engine): Promise<Engine> {
  await t.close();
  return bootEngine({ root: t.root });
}

/** Events are removed after some days. */
const forgetEvents = (t: Engine) => t.server.repo.pruneOldEvents(Date.now() + 1000);

const SAME_NAMES = [step('claude', 'Draft'), step('grok', 'Check'), step('grok', 'Check'), step('claude', 'Draft')];

describe('a relay that waits after a failed step', () => {
  for (const [when, between] of [
    ['at once', async (t: Engine) => t],
    ['after a restart', restarted],
    ['after a restart, days later', async (t: Engine) => (forgetEvents(t), restarted(t))],
  ] as const) {
    it(`goes on with the right texts when steps share agent and name, ${when}`, async () => {
      let t = await bootEngine({ root: newRoot() });
      numbered(t, [4]);
      const run = await t.start(t.thread().id, 'relay', { relayConfig: SAME_NAMES });
      expect((await t.finish(run.id)).status).toBe('paused_on_error');

      t = await between(t);
      numbered(t);
      await t.server.engine.resumeRelay(run.id, 'retry');
      expect((await t.finish(run.id)).status).toBe('completed');
      expect(given(t)).toEqual(['1 TEXT_1', '2 TEXT_2', '3 TEXT_3']);
    });

    it(`remembers the step that was left out, ${when}`, async () => {
      let t = await bootEngine({ root: newRoot() });
      numbered(t, [2, 3]);
      const relayConfig = [step('claude', 'Draft'), step('grok', 'Check'), step('antigravity', 'Finish')];
      const run = await t.start(t.thread().id, 'relay', { relayConfig });
      await t.finish(run.id);
      await t.server.engine.resumeRelay(run.id, 'skip');
      expect((await t.finish(run.id)).status).toBe('paused_on_error');

      t = await between(t);
      numbered(t);
      await t.server.engine.resumeRelay(run.id, 'retry');
      // Something is missing in it, and the last step and the owner are both told.
      expect((await t.finish(run.id)).status).toBe('completed_degraded');
      expect(given(t)).toEqual(['1 TEXT_1']);
      expect(t.of('relay').at(-1)!.system).toContain('Step 2 Check [grok]');
    });
  }

  it('stays off the paid API when it was started like that, also after a restart', async () => {
    let t = await bootEngine({ root: newRoot() });
    numbered(t, [2]);
    const relayConfig = [step('claude', 'Draft'), step('grok', 'Check')];
    const run = await t.start(t.thread().id, 'relay', { relayConfig, noAutoApi: true });
    await t.finish(run.id);

    t = await restarted(t);
    numbered(t);
    const registry = t.server.adapters;
    const seen: unknown[] = [];
    const streamTurn = registry.streamTurn.bind(registry);
    registry.streamTurn = (opts) => (seen.push(opts.noAutoApi), streamTurn(opts));
    await t.server.engine.resumeRelay(run.id, 'retry');
    await t.finish(run.id);
    expect(seen).toEqual([true]);
  });

  it('says so to whoever asks something else meanwhile', async () => {
    const t = await bootEngine();
    numbered(t, [2]);
    const thread = t.thread();
    const relayConfig = [step('claude', 'Draft'), step('grok', 'Check')];
    await t.finish((await t.start(thread.id, 'relay', { relayConfig })).id);
    const res = await t.api<{ error: { code: string; message: string } }>(`/api/threads/${thread.id}/runs`, 'POST', { content: 'And now?' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'RUN_CONFLICT',
      message: 'A relay waits for you in this conversation. Retry its step, leave the step out, or stop it.',
    });
  });
});
