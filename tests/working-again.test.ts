import { afterEach, describe, expect, it } from 'vitest';
import type { RunRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** A run that had ended or paused and works again has to say so, or an open page has no Stop button. */

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

const starts = (t: Engine, runId: string) =>
  t.events(runId, 'run.started').map((e) => (e.payload.run as RunRecord).status);

async function pausedRelay(t: Engine) {
  t.h.fail = ({ phase, agent }) => phase === 'relay' && agent === 'grok';
  const run = await t.start(t.thread().id, 'relay', {
    relayConfig: [
      { agentId: 'claude', role: 'Draft' },
      { agentId: 'grok', role: 'Critique' },
      { agentId: 'antigravity', role: 'Refine' },
    ],
  });
  expect((await t.finish(run.id)).status).toBe('paused_on_error');
  t.h.fail = () => false;
  return run;
}

describe('a run that works again', () => {
  it.each([
    ['one more round', 'round'],
    ['the final answer again', 'synthesize'],
  ])('tells open pages about %s', async (_name, route) => {
    const t = await bootEngine();
    const run = await t.finish((await t.start(t.thread().id, 'council')).id);
    expect(starts(t, run.id)).toEqual(['running']);
    expect((await t.api(`/api/runs/${run.id}/${route}`, 'POST', {})).status).toBeLessThan(300);
    await t.finish(run.id);
    expect(starts(t, run.id)).toEqual(['running', 'running']);
    expect(t.events(run.id, 'run.completed')).toHaveLength(2);
  });

  it.each(['retry', 'skip'] as const)('tells open pages when a paused Relay goes on with %s', async (action) => {
    const t = await bootEngine();
    const run = await pausedRelay(t);
    expect((await t.api(`/api/runs/${run.id}/relay-resume`, 'POST', { action })).status).toBeLessThan(300);
    await t.finish(run.id);
    expect(starts(t, run.id)).toEqual(['running', 'running']);
  });

  it('answers a second tap in plain words', async () => {
    const t = await bootEngine();
    const run = await pausedRelay(t);
    let go = () => {};
    t.h.before = () => new Promise<void>((resolve) => (go = resolve));
    const again = () =>
      t.api<{ error?: { message: string } }>(`/api/runs/${run.id}/relay-resume`, 'POST', { action: 'retry' });
    await again();
    const second = await again();
    expect(second.status).toBe(409);
    expect(second.body.error!.message).toBe('The agents are already going on with this.');
    t.h.before = () => {};
    go();
    await t.finish(run.id);
    expect((await again()).body.error!.message).toBe('There is no step that waits for you here any more.');
  });
});
