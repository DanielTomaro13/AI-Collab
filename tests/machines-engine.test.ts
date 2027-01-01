import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import type { HookRegistry, ObserverEmitResult } from '../src/server/hooks/registry.js';
import { lowerSetup } from '../src/server/machines/setup.js';
import { MACHINE_PROMPT_HASH } from '../src/server/machines/texts.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { MACHINE_TOOLS } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { closeAll, type Call } from './engine-harness.js';
import { bootMachines, run, type MachineEngine } from './machines-engine.js';
import { planOf, READERS } from './workflow-harness.js';

/** Real runs in a workspace, with mock agents and the pretend place. */

afterEach(closeAll);

const toolsOf = ({ req }: Call): string[] => req.gateway?.tools.map(({ given }) => given) ?? [];
const ask = (t: MachineEngine, thread: string, agent: ProviderId, content: string) =>
  t.start(thread, 'parallel', { selectedAgents: [agent], content });
const TOLD = 'You have a computer of your own for this conversation';

describe('one AI with a workspace', () => {
  it('works there, and what it did is written down', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    expect(t.areThere()).toEqual([]);
    const asked = await ask(t, thread, 'claude', `Write it ${run('echo one > list.txt; echo written', 'Writing the list')}`);
    expect(await t.finish(asked.id)).toMatchObject({ status: 'completed' });

    expect(fs.readFileSync(t.at(thread, 'list.txt'), 'utf8')).toBe('one\n');
    const [call] = t.of('direct');
    expect(toolsOf(call!)).toEqual([...MACHINE_TOOLS]);
    expect(call!.system).toContain(TOLD);
    expect(call!.system).toContain(`Your folder is ${t.at(thread)}.`);
    expect(call!.system).not.toContain('connected services');
    const [answer] = t.messages(asked.id, 'reply');
    expect(answer!.content).toContain('written');
    expect(t.steps(thread)).toMatchObject([
      { messageId: answer!.id, agent: 'claude', tool: 'workspace_run', why: 'Writing the list', command: 'echo one > list.txt; echo written', state: 'done', exitCode: 0, tail: 'written\n' },
    ]);
    expect((await t.api(`/api/messages/${answer!.id}/steps`)).body).toMatchObject({ steps: t.steps(thread), made: [], sentBytes: 0 });

    expect(t.accessOf(asked.id)).toMatchObject({ machine: { knowsYou: false }, agents: { claude: { machine: true } }, projectId: null });
    expect(t.server.repo.getRun(asked.id)!.configSnapshot.machinePromptHash).toBe(MACHINE_PROMPT_HASH);
    // It stays awake for a while, for the next question.
    expect(t.areOn()).toEqual([t.refOf(thread)]);
    expect((await t.api<{ machine: object }>(`/api/threads/${thread}`)).body.machine).toMatchObject({ machine: { state: 'awake', title: 'Price list' }, wait: null });
  });

  it('finds its files again with the next question, whoever is asked', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    await t.finish((await ask(t, thread, 'claude', run('echo one > list.txt'))).id);
    const second = await ask(t, thread, 'grok', run('cat list.txt'));
    await t.finish(second.id);
    expect(t.messages(second.id, 'reply')[0]!.content).toContain('one');
    expect(t.areThere()).toHaveLength(1);
  });

  it('has left nothing running when the answer is over', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const asked = await ask(t, thread, 'claude', run('while true; do date +%s%N > tick; sleep 0.05; done', 'Counting', 0.3));
    await t.finish(asked.id);
    expect(t.steps(thread)).toMatchObject([{ state: 'stopped' }]);
    const last = fs.readFileSync(t.at(thread, 'tick'), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fs.readFileSync(t.at(thread, 'tick'), 'utf8')).toBe(last);
  });

  it('is told nothing about the owner until that is let in, and suggests nothing to remember', async () => {
    const t = await bootMachines();
    const { repo } = t.server;
    repo.createProfile({ name: 'About you', kind: 'user_default', contentMd: 'I live in Lisbon.' });
    new MemoryStore(repo.db).setSuggests(true);
    const thread = await t.withMachine('Trip', { useUserProfile: true });
    const typed = { typed: true, selectedAgents: ['claude' as const], content: 'From now on always use euros in every price.' };
    const usual = await t.start(t.thread({ title: 'Trip', useUserProfile: true }).id, 'parallel', typed);
    await t.finish(usual.id);
    expect(repo.getRun(usual.id)!.configSnapshot.remember).toBeDefined();
    t.calls.length = 0;
    await t.finish((await t.start(thread, 'parallel', typed)).id);
    expect((await t.api(`/api/threads/${thread}/machine`, 'PUT', { knowsYou: true })).status).toBe(200);
    const second = await t.start(thread, 'parallel', typed);
    await t.finish(second.id);
    const [closed, open] = t.of('direct').map(({ system, prompt }) => `${system}\n${prompt}`);
    expect(closed).not.toContain('Lisbon');
    expect(open).toContain('Lisbon');
    expect(open).toContain(TOLD);
    expect(t.accessOf(second.id).machine).toEqual({ knowsYou: true });
    expect(repo.getRun(second.id)!.configSnapshot.remember).toBeUndefined();
  });

  it('answers without it when it may not use it, and that is said', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    await t.lower({ withoutAgents: ['grok'] });
    const asked = await ask(t, thread, 'grok', run('echo one'));
    await t.finish(asked.id);
    expect(toolsOf(t.of('direct')[0]!)).toEqual([]);
    expect(t.of('direct')[0]!.system).not.toContain(TOLD);
    expect(t.accessOf(asked.id).machine).toBeUndefined();
    expect(t.notices(asked.id)).toEqual(['Grok answers without the workspace. You have not let it use one.']);
    expect(t.areThere()).toEqual([]);
  });

  it('says that all workspaces are switched off, and not that this one may not use it', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    await t.lower({ isOn: false });
    const asked = await ask(t, thread, 'claude', run('echo one'));
    await t.finish(asked.id);
    expect(t.notices(asked.id)).toEqual(['Claude answers without the workspace. Workspaces are switched off.']);
    // Without a folder in it there is nothing to say at the answer.
    expect(t.server.repo.getRun(asked.id)!.configSnapshot).not.toHaveProperty('withoutMachine');
  });

  it('is asked again in the same workspace, but never over the paid API', async () => {
    const t = await bootMachines({ env: { ANTHROPIC_API_KEY: ['sk-ant-', 'made-up'].join('') } });
    const thread = await t.withMachine();
    const asked = await ask(t, thread, 'claude', run('echo again >> list.txt'));
    await t.finish(asked.id);
    const [answer] = t.messages(asked.id, 'reply');
    expect(await t.retry(answer!.id, { forceApiFallback: true })).toMatchObject({ status: 409, error: 'The paid API cannot use the workspace.' });
    expect((await t.retry(answer!.id)).message).toMatchObject({ status: 'completed' });
    expect(fs.readFileSync(t.at(thread, 'list.txt'), 'utf8')).toBe('again\nagain\n');
    await t.server.machines.settled();
    expect(t.server.machines.overview()).toMatchObject({ machines: [{ state: 'awake' }], waits: [] });
  });
});

describe('a workspace that cannot start', () => {
  it('ends the answer with the reason, and lets the next question have it', async () => {
    let free = 2.4 * 1024 ** 3;
    const t = await bootMachines({ machines: { freeBytes: async () => free } });
    const thread = await t.withMachine();
    const asked = await ask(t, thread, 'claude', run('echo one'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'failed' });
    const [answer] = t.messages(asked.id, 'reply');
    expect(answer).toMatchObject({ status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: 'Your Mac has 2 GB left. The workspace needs 5.' });
    expect(t.calls).toEqual([]);
    expect(t.server.machines.overview().waits).toEqual([]);
    free = Infinity;
    expect((await t.retry(answer!.id)).message).toMatchObject({ status: 'completed' });
  });
});

describe('who is asked', () => {
  const auto = (t: MachineEngine, thread: string, content: string) =>
    t.start(thread, 'parallel', { mode: undefined, routing: 'auto', selectedAgents: undefined, content });
  const TEAM = 'All of you: review this launch plan and tell me what breaks first.';

  it('is one AI that may use it, when Auto chooses', async () => {
    const t = await bootMachines();
    const elsewhere = await auto(t, t.thread().id, TEAM);
    expect(elsewhere.selectedAgents.length).toBeGreaterThan(1);
    await t.finish(elsewhere.id);
    const thread = await t.withMachine();
    await t.lower({ withoutAgents: ['claude', 'antigravity', 'codex'] });
    const asked = await auto(t, thread, TEAM);
    expect(asked).toMatchObject({ mode: 'parallel', selectedAgents: ['grok'] });
    await t.finish(asked.id);
    expect(t.accessOf(asked.id).machine).toBeDefined();
  });

  it('is somebody else at a limit only when that one may use it too', async () => {
    const t = await bootMachines({ env: { ANTHROPIC_API_KEY: ['sk-ant-', 'made-up'].join('') } });
    const thread = await t.withMachine();
    const { adapters } = t.server;
    const limit = () => (adapters.getAdapter('claude') as MockProviderAdapter).setFaultOptions({ failWithCode: 'CLI_SUBSCRIPTION_CAP', resetsAtMs: Date.now() + 60_000 });
    await t.lower({ withoutAgents: ['codex', 'antigravity'] });
    limit();
    const first = await t.finish((await auto(t, thread, 'Fix this TypeScript function')).id);
    expect(first).toMatchObject({ status: 'completed', selectedAgents: ['grok'] });
    expect(t.accessOf(first.id)).toMatchObject({ machine: {}, agents: { grok: { machine: true } } });

    adapters.resetCircuit('claude');
    await t.lower({ withoutAgents: ['grok'] });
    const second = await t.finish((await auto(t, thread, 'Fix this TypeScript function')).id);
    expect(second).toMatchObject({ status: 'failed', errorCode: 'CLI_SUBSCRIPTION_CAP', selectedAgents: ['claude'] });
  });

  it.each(['parallel', 'collaborate', 'council'] as const)('has none when several work at the same time: %s', async (mode) => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const asked = await t.start(thread, mode, { content: run('echo one') });
    await t.finish(asked.id);
    expect(t.accessOf(asked.id).machine).toBeUndefined();
    expect(t.calls.flatMap(toolsOf)).toEqual([]);
    expect(t.calls.some(({ system }) => system.includes(TOLD))).toBe(false);
    expect(t.areThere()).toEqual([]);
  });

  it('has none in the steps of a workflow', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    t.server.workflows.begin('w', thread, planOf(READERS));
    await t.waitFor(() => t.server.workflows.view(thread).find(({ id }) => id === 'w')?.state === 'done', 'the workflow');
    expect(t.of('direct').length).toBeGreaterThan(1);
    expect(t.calls.flatMap(toolsOf)).toEqual([]);
    expect(t.areThere()).toEqual([]);
  });

  it('has none when nobody is there', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const ceiling = { claude: { web: false, files: false, changes: false } };
    const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], extras: { unattended: true, ceiling }, content: run('echo one') });
    await t.finish(asked.id);
    expect(t.accessOf(asked.id).machine).toBeUndefined();
    expect(t.areThere()).toEqual([]);
  });
});

describe('a Relay', () => {
  const relayConfig = [
    { agentId: 'claude' as const, role: 'Writes' },
    { agentId: 'grok' as const, role: 'Checks' },
  ];

  it('hands the workspace on from step to step, and nobody gets it in between', async () => {
    const t = await bootMachines();
    const [thread, other] = [await t.withMachine(), await t.withMachine('Another one')];
    let goOn = () => {};
    t.h.before = (call) => (call.phase === 'relay' && call.agent === 'grok' ? new Promise((resolve) => (goOn = resolve)) : undefined);
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('echo step >> steps.txt; cat steps.txt') });
    await t.waitFor(() => t.of('relay').length === 1, 'the first step');
    const waiting = await ask(t, other, 'claude', run('echo other'));
    await t.waitFor(() => t.of('relay').length === 2, 'the second step');
    expect(t.server.machines.overview()).toMatchObject({
      machines: expect.arrayContaining([expect.objectContaining({ threadId: thread, state: 'working', work: expect.objectContaining({ agent: 'grok' }) })]),
      waits: [{ threadId: other, runId: waiting.id, agent: 'claude', behind: { threadId: thread, title: 'Price list', agent: 'grok' } }],
    });
    expect(t.of('direct')).toEqual([]);
    goOn();
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(t.messages(relay.id, 'relay_step').map(({ content }) => content.match(/step/g)?.length)).toEqual([1, 2]);
    expect(await t.finish(waiting.id)).toMatchObject({ status: 'completed' });
    expect(t.areOn()).toEqual([t.refOf(other)]);
  });

  it('begins each step with nothing running from the one before', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const look = 'a=$(cat tick); sleep 0.3; [ "$a" = "$(cat tick)" ] && echo stands still || echo goes on';
    const relay = await t.start(thread, 'relay', { relayConfig, content: run(`if [ -e tick ]; then ${look}; else while true; do date +%s%N > tick; sleep 0.05; done; fi`, 'Counting', 2) });
    await t.finish(relay.id);
    expect(t.steps(thread)).toMatchObject([{ state: 'stopped' }, { state: 'done', tail: 'stands still\n' }]);
  });

  it.each([
    ['is gone on with', 'paused_on_error', 'relay' as const],
    ['has an answer that is asked again', 'completed', 'parallel' as const],
  ])('keeps it when the run %s while devices are still being told', async (_what, state, mode) => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    let tell: (what: ObserverEmitResult) => void = () => {};
    const { hooks } = t.server.engine as unknown as { hooks: HookRegistry };
    const told = vi.spyOn(hooks, 'emitOnRunComplete').mockImplementationOnce(() => new Promise((resolve) => (tell = resolve)));
    let fails = mode === 'relay';
    t.h.fail = ({ phase, agent }) => fails && phase === 'relay' && agent === 'grok';
    const content = run('test -e again && sleep 1; touch again; echo through');
    const { id } = await t.start(thread, mode, mode === 'relay' ? { relayConfig, content } : { selectedAgents: ['claude'], content });
    await t.waitFor(() => told.mock.calls.length === 1 && t.server.repo.getRun(id)?.status === state, state);
    fails = false;
    const before = t.steps(thread).length;
    const again = mode === 'relay' ? t.api(`/api/runs/${id}/relay-resume`, 'POST', { action: 'retry' }) : t.retry(t.messages(id, 'reply')[0]!.id);
    await t.waitFor(() => t.steps(thread).length > before, 'the next step');
    tell({ executions: [], failedCount: 0 });
    await again;
    await t.waitFor(() => t.steps(thread).at(-1)!.state !== 'running', 'its end');
    expect(t.steps(thread).at(-1)).toMatchObject({ state: 'done', tail: 'through\n' });
    await t.finish(id);
  });

  it('gives it back while it waits for the owner after a step that failed', async () => {
    const t = await bootMachines();
    const [thread, other] = [await t.withMachine(), await t.withMachine('Another one')];
    let fails = true;
    t.h.fail = ({ phase, agent }) => fails && phase === 'relay' && agent === 'grok';
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('echo step >> steps.txt') });
    expect(await t.finish(relay.id)).toMatchObject({ status: 'paused_on_error' });
    expect(await t.finish((await ask(t, other, 'claude', run('echo other'))).id)).toMatchObject({ status: 'completed' });
    fails = false;
    expect((await t.api(`/api/runs/${relay.id}/relay-resume`, 'POST', { action: 'retry' })).status).toBeLessThan(300);
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(fs.readFileSync(t.at(thread, 'steps.txt'), 'utf8')).toBe('step\nstep\n');
  });
});

describe('a second question', () => {
  /** The first one works until it is let go. */
  async function busy(t: MachineEngine) {
    const [thread, other] = [await t.withMachine(), await t.withMachine('Another one')];
    let goOn = () => {};
    t.h.during = ({ agent }) => (agent === 'claude' ? new Promise((resolve) => (goOn = resolve)) : undefined);
    const first = await ask(t, thread, 'claude', run('echo first'));
    await t.waitFor(() => t.messages(first.id, 'reply')[0]?.content, 'the first words');
    const second = await ask(t, other, 'grok', run('echo second'));
    await t.waitFor(() => t.server.machines.overview().waits[0], 'the wait');
    return { thread, other, first, second, goOn: () => ((t.h.during = undefined), goOn()) };
  }

  it('waits until the first is through, and says for whom', async () => {
    const t = await bootMachines();
    const { thread, other, first, second, goOn } = await busy(t);
    const { body } = await t.api<{ machine: { wait: object } }>(`/api/threads/${other}`);
    expect(body.machine.wait).toMatchObject({ runId: second.id, agent: 'grok', behind: { threadId: thread, title: 'Price list', agent: 'claude' } });
    expect(t.of('direct', 'grok')).toEqual([]);
    goOn();
    await t.finish(first.id);
    expect(await t.finish(second.id)).toMatchObject({ status: 'completed' });
    expect(t.messages(second.id, 'reply')[0]!.content).toContain('second');
    expect(t.areOn()).toEqual([t.refOf(other)]);
    const news = t.server.repo.getEventsAfter(other, 0).filter(({ type }) => type === 'machine.updated').map(({ payload }) => payload as { wait: unknown; machine: { state: string } | null });
    expect(news.some(({ wait }) => wait !== null)).toBe(true);
    expect(news.at(-1)).toMatchObject({ wait: null, machine: { state: 'awake' } });
  });

  it('goes on without it when the owner does not want to wait', async () => {
    const t = await bootMachines();
    const { other, first, second, goOn } = await busy(t);
    expect((await t.api(`/api/runs/${second.id}/without-machine`, 'POST', {})).body).toEqual({ ok: true });
    expect(await t.finish(second.id)).toMatchObject({ status: 'completed' });
    const [call] = t.of('direct', 'grok');
    expect(toolsOf(call!)).toEqual([]);
    expect(call!.system).not.toContain(TOLD);
    expect(t.accessOf(second.id)).not.toHaveProperty('machine');
    expect(t.accessOf(second.id).agents.grok).not.toHaveProperty('machine');
    expect(t.store.ofThread(other)).toMatchObject({ ref: null });
    expect((await t.api(`/api/runs/${first.id}/without-machine`, 'POST', {})).body).toEqual({ ok: false });
    goOn();
    await t.finish(first.id);
  });

  it('ends when the owner takes it from the AI that waits', async () => {
    const t = await bootMachines();
    const { first, second, goOn } = await busy(t);
    await t.lower({ withoutAgents: ['grok'] });
    expect(await t.finish(second.id)).toMatchObject({ status: 'failed', errorCode: 'MACHINE_ENDED' });
    expect(t.of('direct', 'grok')).toEqual([]);
    goOn();
    expect(await t.finish(first.id)).toMatchObject({ status: 'completed' });
  });

  it('can be stopped while it waits, and the first one goes on', async () => {
    const t = await bootMachines();
    const { first, second, goOn } = await busy(t);
    await t.api(`/api/runs/${second.id}/stop`, 'POST', {});
    expect(await t.finish(second.id)).toMatchObject({ status: 'aborted' });
    expect(t.server.machines.overview().waits).toEqual([]);
    goOn();
    expect(await t.finish(first.id)).toMatchObject({ status: 'completed' });
  });
});

describe('the end of a workspace in the middle of an answer', () => {
  /** Claude waits for a long command. */
  async function working(t: MachineEngine) {
    const thread = await t.withMachine();
    const asked = await ask(t, thread, 'claude', run('while true; do date +%s%N > tick; sleep 0.05; done', 'Counting', 200));
    await t.waitFor(() => t.steps(thread)[0]?.state === 'running' && fs.existsSync(t.at(thread, 'tick')), 'the command');
    return { thread, asked, machine: t.store.ofThread(thread)! };
  }
  const timed = async (what: () => Promise<unknown>): Promise<number> => {
    const from = performance.now();
    await what();
    return performance.now() - from;
  };

  it('comes with the stop of the answer, from outside and at once', async () => {
    const t = await bootMachines();
    const { thread, asked } = await working(t);
    expect(await timed(() => t.api(`/api/runs/${asked.id}/stop`, 'POST', {}))).toBeLessThan(3_000);
    expect(t.areOn()).toEqual([]);
    expect(t.steps(thread)).toMatchObject([{ state: 'stopped' }]);
    expect(await t.finish(asked.id)).toMatchObject({ status: 'aborted' });
  });

  it.each([
    ['stops it', (t: MachineEngine, { machine }: { machine: { id: string } }) => t.api(`/api/machines/${machine.id}/stop`, 'POST', {}), 'You stopped the workspace. The files are still there.'],
    ['takes it from this AI', (t: MachineEngine) => t.lower({ withoutAgents: ['claude'] }), 'You took the workspace away. The files are still there.'],
    ['switches all of them off', (t: MachineEngine) => t.lower({ isOn: false }), 'You took the workspace away. The files are still there.'],
    ['switches it off here', (t: MachineEngine, { thread }: { thread: string }) => t.api(`/api/threads/${thread}/machine`, 'DELETE'), 'You took the workspace away. The files are still there.'],
  ] as const)('ends the answer when the owner %s', async (_what, act, words) => {
    const t = await bootMachines();
    const at = await working(t);
    expect(await timed(() => act(t, at as never))).toBeLessThan(3_000);
    expect(t.areOn()).toEqual([]);
    expect(await t.finish(at.asked.id)).toMatchObject({ status: 'failed', errorCode: 'MACHINE_ENDED' });
    expect(t.messages(at.asked.id, 'reply')).toMatchObject([{ status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: words }]);
    expect(t.steps(at.thread)).toMatchObject([{ state: 'stopped' }]);
    expect(fs.existsSync(t.at(at.thread, 'tick'))).toBe(true);
    if (!words.startsWith('You took')) return;
    // With the next try it is not there either.
    expect((await t.retry(t.messages(at.asked.id, 'reply')[0]!.id)).message).toMatchObject({ status: 'completed' });
    expect(t.areOn()).toEqual([]);
  }, 20_000);

  it('comes when somebody at the Mac takes it away, past the app', async () => {
    const t = await bootMachines();
    const { asked } = await working(t);
    lowerSetup(t.server.repo.db, { withoutAgents: ['claude'] });
    expect(await t.finish(asked.id)).toMatchObject({ status: 'failed', errorCode: 'MACHINE_ENDED' });
    expect(t.areOn()).toEqual([]);
  });

  it('does not wait for a program that goes on after a stop', async () => {
    const t = await bootMachines();
    const adapter = t.server.adapters.getAdapter('claude') as MockProviderAdapter;
    const answer = adapter.streamTurn.bind(adapter);
    let isThrough = false;
    // Whatever it is told, it needs two more seconds.
    adapter.streamTurn = async function* (req) {
      try {
        yield* answer(req);
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        isThrough = true;
      }
    };
    const { asked } = await working(t);
    void t.api(`/api/runs/${asked.id}/stop`, 'POST', {});
    await t.waitFor(() => t.areOn().length === 0, 'the end of the workspace');
    expect(isThrough).toBe(false);
    await t.finish(asked.id);
  });

  it('comes after an hour of work', async () => {
    const t = await bootMachines({ machines: { answerMs: 700 } });
    const { asked } = await working(t);
    await t.finish(asked.id);
    expect(t.messages(asked.id, 'reply')).toMatchObject([{ status: 'error', errorDetail: 'Stopped after 60 minutes. The files are still there.' }]);
    await t.server.machines.settled();
    expect(t.areOn()).toEqual([]);
  });

  it('comes with the end of the conversation, and nothing of it is left', async () => {
    const t = await bootMachines();
    const { thread } = await working(t);
    expect((await t.api(`/api/threads/${thread}`, 'DELETE')).status).toBe(200);
    await t.server.machines.settled();
    await t.waitFor(() => t.areThere().length === 0, 'the end of the workspace');
    expect(t.store.list()).toEqual([]);
  });

  it('comes with the end of the app', async () => {
    const t = await bootMachines();
    const { thread } = await working(t);
    const ref = t.refOf(thread);
    await t.close();
    expect(t.areOn()).toEqual([]);
    expect(t.areThere()).toEqual([ref]);
  });

  it('comes with the end of the app, also when nobody was at work', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    await t.finish((await ask(t, thread, 'claude', run('echo one'))).id);
    expect(t.areOn()).toEqual([t.refOf(thread)]);
    await t.close();
    expect(t.areOn()).toEqual([]);
  });
});
