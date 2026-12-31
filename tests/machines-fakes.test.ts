import { afterEach, expect, it } from 'vitest';
import type { Moment } from '../src/shared/machines.js';
import { FakeMachines, SETUP } from './e2e/fakes-machines.js';
import { fakeMessage, fakeRun, fakeThread } from './e2e/fakes.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, run } from './machines-engine.js';
import { until } from './machines-holding.js';

/** What browser tests get in place of workspaces has to look like what the real server says. */

afterEach(closeAll);

/** Names and kinds of what is in an answer, whatever its values are. Of a list its first one. */
function shapeOf(what: unknown): unknown {
  if (Array.isArray(what)) return what.length === 0 ? [] : [shapeOf(what[0])];
  if (what === null) return null;
  return typeof what === 'object' ? Object.fromEntries(Object.entries(what).sort().map(([name, of]) => [name, shapeOf(of)])) : typeof what;
}

it('answers like the real server', async () => {
  const t = await bootMachines();
  const thread = t.thread({ title: 'Price list' }).id;
  const fake = new FakeMachines({ thread: fakeThread({ id: thread, title: 'Price list' }) });
  fake.setup = { ...SETUP, wall: null };
  let real = '';

  async function both(what: string, body?: unknown, query = ''): Promise<{ status: number; body: { error?: unknown } }> {
    const [method, path] = what.split(' ') as [string, string];
    const inFake = (() => {
      try {
        return { status: 200, body: JSON.parse(JSON.stringify(fake.answer(what.replace('MACHINE', 'm-1'), body, new URLSearchParams(query)))) as object };
      } catch (error) {
        if (error instanceof Error) throw error;
        const { status, message, problem } = error as { status: number; message: string; problem?: string };
        return { status, body: { error: { message, problem } } };
      }
    })();
    const answer = await t.api<{ error?: { message: string; problem?: string } }>(`${path.replace('MACHINE', real)}${query ? `?${query}` : ''}`, method, body);
    expect([what, inFake.status]).toEqual([what, answer.status]);
    const { error } = answer.body;
    if (error) expect(inFake.body).toEqual({ error: { message: error.message, problem: error.problem } });
    else expect([what, shapeOf(inFake.body)]).toEqual([what, shapeOf({ ...answer.body, ...('thread' in answer.body ? { thread: fake.thread } : {}) })]);
    return answer;
  }

  await both('GET /api/machines');
  await both('PATCH /api/machines', { isOn: true });
  await both('PATCH /api/machines', { withoutAgents: ['grok'] });
  await both(`PUT /api/threads/${thread}/machine`, {});
  await both(`PUT /api/threads/none/machine`, {});
  await both(`POST /api/runs/none/without-machine`, {});

  const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('mkdir -p results; echo 1 > results/prices.pdf') });
  await t.finish(asked.id);
  real = t.store.ofThread(thread)!.id;
  const step = t.steps(thread)[0]!;
  const before: Moment = { to: step.messageId, title: 'Price list', agent: 'claude', at: step.startedAt, answers: 1, steps: 1 };
  fake.add({ state: 'awake', steps: [step], title: 'Price list', size: SETUP.size });
  fake.files = { 'results/prices.pdf': '1\n' };
  await both('GET /api/machines');
  // Only its own page tells how it was before.
  fake.machines[0]!.moments = { list: [before], bytes: 0 };
  await both('GET /api/machines/MACHINE');
  delete fake.machines[0]!.moments;
  await both('GET /api/machines/MACHINE/files', undefined, 'path=results');
  await both('GET /api/machines/MACHINE/files', undefined, 'path=results/prices.pdf');
  await both('GET /api/machines/MACHINE/files', undefined, 'path=nothing');
  const long = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('sleep 60') });
  await until(() => t.steps(thread).some(({ state }) => state === 'running'));
  fake.machines[0]!.state = 'working';
  await both('POST /api/machines/check', {});
  await both('POST /api/machines/MACHINE/stop', {});
  await t.finish(long.id);
  await both('GET /api/machines/MACHINE/files', undefined, 'path=results');
  await both('POST /api/machines/MACHINE/wake', {});
  await both('POST /api/machines/stop', {});
  await both('POST /api/machines/MACHINE/fresh', {});
  await both(`DELETE /api/threads/${thread}/machine`);
  await both('GET /api/machines');
  await both('GET /api/messages/none/steps');
  await both('DELETE /api/machines/MACHINE');
  await both('DELETE /api/machines/MACHINE');
  await both('PATCH /api/machines', { isOn: false });
  await both(`PUT /api/threads/${thread}/machine`, {});
});

it('goes along with the conversation only once it had a workspace', () => {
  const conversation = { thread: fakeThread(), runs: [fakeRun()], rounds: [], messages: [fakeMessage({})], workItems: [] };
  const fake = new FakeMachines(conversation);
  expect(JSON.stringify({ ...conversation })).not.toContain('machine');
  fake.switchOn({}, {});
  expect({ ...conversation }).toMatchObject({ machine: { machine: { id: 'm-1', state: 'asleep' }, wait: null }, givenFiles: [] });
});
