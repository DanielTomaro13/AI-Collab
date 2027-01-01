import { afterEach, expect, it } from 'vitest';
import type { MachineAnswer, MachineDetail, Moment, WentBack } from '../src/shared/machines.js';
import type { ThreadRecord } from '../src/shared/types.js';
import { FakeMachines, SETUP } from './e2e/fakes-machines.js';
import { fakeMessage, fakeRun, fakeThread } from './e2e/fakes.js';
import { closeAll } from './engine-harness.js';
import { bootMachines, run } from './machines-engine.js';
import { until } from './machines-holding.js';

/** What browser tests get in place of workspaces has to look like what the real server says. */

afterEach(closeAll);

/** Names and kinds of what is in an answer, whatever its values are. Of a list its first one, and of a run only the names. */
function shapeOf(what: unknown): unknown {
  if (Array.isArray(what)) return what.length === 0 ? [] : [shapeOf(what[0])];
  if (what === null) return null;
  return typeof what === 'object' ? Object.fromEntries(Object.entries(what).sort().map(([name, of]) => [name, name === 'run' && of ? Object.keys(of as object).sort() : shapeOf(of)])) : typeof what;
}

/** The real server and what stands in its place, asked the same. */
async function pair() {
  const t = await bootMachines();
  const thread = t.thread({ title: 'Price list' }).id;
  const fake = new FakeMachines({ thread: fakeThread({ id: thread, title: 'Price list' }) });
  fake.setup = { ...SETUP, wall: null };

  /** `MACHINE` in a path is the workspace of the conversation. */
  async function both<T extends object = object>(what: string, body?: unknown, query = ''): Promise<{ status: number; body: T & { error?: { message: string } } }> {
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
    const real = t.store.ofThread(thread)?.id ?? 'none';
    const answer = await t.api<T & { error?: { message: string; problem?: string } }>(`${path.replace('MACHINE', real)}${query ? `?${query}` : ''}`, method, body);
    expect([what, inFake.status]).toEqual([what, answer.status]);
    const { error } = answer.body;
    if (error) expect(inFake.body).toEqual({ error: { message: error.message, problem: error.problem } });
    else expect([what, shapeOf(inFake.body)]).toEqual([what, shapeOf({ ...answer.body, ...('thread' in answer.body ? { thread: fake.thread } : {}) })]);
    return answer;
  }
  return { t, thread, fake, both };
}

it('answers like the real server', async () => {
  const { t, thread, fake, both } = await pair();

  await both('GET /api/machines');
  await both('PATCH /api/machines', { isOn: true });
  await both('PATCH /api/machines', { withoutAgents: ['grok'] });
  await both(`PUT /api/threads/${thread}/machine`, {});
  await both(`PUT /api/threads/none/machine`, {});
  await both(`POST /api/runs/none/without-machine`, {});

  const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('mkdir -p results; echo 1 > results/prices.pdf') });
  await t.finish(asked.id);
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

it('goes back like the real server', async () => {
  const { t, thread, fake, both } = await pair();
  const BACK = 'POST /api/machines/MACHINE/back';
  const news = () => expect(shapeOf(fake.newsOf(thread))).toEqual(shapeOf(t.server.machines.newsOf(thread)));
  const ask = async (content: string): Promise<string> => {
    const { id } = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content });
    await t.finish(id);
    return t.messages(id, 'reply')[0]!.id;
  };
  const { body } = await t.api<{ thread: ThreadRecord }>(`/api/threads/${thread}/machine`, 'PUT', {});
  fake.thread.machine = body.thread.machine;
  const messages = [await ask(run('echo 1 > one.txt')), await ask(run('echo 2 > two.txt')), await ask(run('echo 3 > three.txt'))];
  const [first, , last] = messages as [string, string, string];

  // How it stands comes from the real one, so that both begin with the same.
  for (const id of messages) fake.answers[id] = (await t.api<MachineAnswer>(`/api/messages/${id}/steps`)).body;
  const { machine } = (await t.api<{ machine: MachineDetail }>(`/api/machines/${t.store.ofThread(thread)!.id}`)).body;
  fake.add({ ...machine, id: 'm-1' });
  expect(fake.answers[last]!.back).toMatchObject({ answers: 1, steps: 1, canTryAgain: true });
  expect(fake.answers[first]!.back).toMatchObject({ answers: 3, steps: 3, canTryAgain: false });
  await both('GET /api/machines/MACHINE');
  news();

  await both(BACK, { to: 'none' });
  await both(BACK, { undo: true });
  await both(BACK, { to: first, again: true });
  await both(BACK, { to: last });
  for (const id of messages) await both(`GET /api/messages/${id}/steps`);
  await both('GET /api/machines/MACHINE');
  news();
  await both(BACK, { to: last });
  await both(BACK, { undo: true });
  for (const id of messages) await both(`GET /api/messages/${id}/steps`);
  await both('GET /api/machines/MACHINE');
  news();
  await both(BACK, { to: first });
  // It was not made yet then. Only the real one knows that by itself.
  Object.assign(fake.machines[0]!, { size: null, isEmpty: true });
  for (const id of messages) await both(`GET /api/messages/${id}/steps`);
  await both('GET /api/machines/MACHINE');
  news();
  await both(BACK, { undo: true });
  fake.machines[0]!.size = machine.size;
  delete fake.machines[0]!.isEmpty;

  const { body: again } = await both<WentBack>(BACK, { to: last, again: true });
  await t.finish(again.run!.id);
  const long = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('sleep 60') });
  await until(() => t.steps(thread).some(({ state }) => state === 'running'));
  fake.machines[0]!.state = 'working';
  await both(BACK, { undo: true });
  await both('POST /api/machines/MACHINE/stop', {});
  await t.finish(long.id);
  await both(`DELETE /api/threads/${thread}/machine`);
  await both(BACK, { undo: true });
  await both('PATCH /api/machines', { isOn: false });
  await both(BACK, { undo: true });
});

it('goes along with the conversation only once it had a workspace', () => {
  const conversation = { thread: fakeThread(), runs: [fakeRun()], rounds: [], messages: [fakeMessage({})], workItems: [] };
  const fake = new FakeMachines(conversation);
  expect(JSON.stringify({ ...conversation })).not.toContain('machine');
  fake.switchOn({}, {});
  expect({ ...conversation }).toMatchObject({ machine: { machine: { id: 'm-1', state: 'asleep' }, wait: null }, givenFiles: [] });
});
