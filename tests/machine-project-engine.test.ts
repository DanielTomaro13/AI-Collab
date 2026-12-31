import { afterEach, describe, expect, it } from 'vitest';
import { resolveTurnAccess, snapshotRunAccess } from '../src/server/access.js';
import type { MockProviderAdapter } from '../src/server/adapters/mock.js';
import { MACHINE_PROMPT_HASH, PROJECT_PROMPT_HASH } from '../src/server/machines/texts.js';
import { choiceOf } from '../src/shared/access.js';
import type { ProviderId, RunRecord } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { connect } from './connections-harness.js';
import { AGENTS, closeAll, type Call } from './engine-harness.js';
import { bootMachines, run, type MachineEngine } from './machines-engine.js';
import { bootWithProjects, type WithProjects } from './project-stand-in.js';

/** Who may work beside a project in a workspace, and what a run knows of it. */

afterEach(closeAll);

const toolsOf = ({ req }: Call): string[] => req.gateway?.tools.map(({ given }) => given) ?? [];
const hadIt = (call: Call): boolean => toolsOf(call).includes('workspace_run');
const ask = (t: MachineEngine, thread: string, agent: ProviderId, content: string) =>
  t.start(thread, 'parallel', { selectedAgents: [agent], content });
const auto = (t: MachineEngine, thread: string, content: string) =>
  t.start(thread, 'parallel', { mode: undefined, routing: 'auto', selectedAgents: undefined, content });
const again = (t: MachineEngine, runId: string, body: object = {}) => t.api<{ run: RunRecord }>(`/api/runs/${runId}/again`, 'POST', body);
const answerOf = (t: MachineEngine, runId: string) => t.messages(runId, 'reply')[0]!;
const relayConfig = [{ agentId: 'claude' as const, role: 'Writes' }, { agentId: 'grok' as const, role: 'Checks' }];
const READS = { web: false, files: true, changes: false };
const NOT_FILES = { files: false, changes: false };
const KEPT_OUT = 'Grok answers without the workspace. “shop” is in it, and you have not let Grok read files.';

async function boot(opts?: Parameters<typeof bootWithProjects>[0]) {
  const t = await bootWithProjects(opts);
  for (const agent of [...AGENTS, 'codex' as const]) t.limit(agent, READS);
  return t;
}

describe('a run in a workspace', () => {
  it('without a project knows and gets exactly what it did before there were any', async () => {
    const [plain, t] = [await bootMachines(), await boot()];
    for (const each of [plain, t]) {
      const thread = await each.withMachine();
      const alone = await ask(each, thread, 'claude', run('echo one'));
      await each.finish(alone.id);
      expect(JSON.stringify(each.accessOf(alone.id))).toBe(
        '{"web":false,"projectId":null,"projectName":null,"changes":false,"agents":{"claude":{"web":false,"files":false,"changes":false,"machine":true}},"machine":{"knowsYou":false}}',
      );
      const relay = await each.start(thread, 'relay', { relayConfig, content: run('echo one') });
      await each.finish(relay.id);
      expect(JSON.stringify(each.accessOf(relay.id).machine)).toBe('{"knowsYou":false}');
      expect([...each.notices(alone.id), ...each.notices(relay.id)]).toEqual([]);
      expect(each.server.repo.getRun(alone.id)!.configSnapshot).not.toHaveProperty('projectPromptHash');
    }
    expect(t.opened.map((turn) => Object.keys(turn))).toEqual(Array(3).fill(['threadId', 'runId', 'messageId', 'agent', 'signal']));
  });

  it('names the project, and no folder of the Mac goes along', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const asked = await ask(t, thread, 'claude', run('ls'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'completed' });
    expect(t.accessOf(asked.id)).toMatchObject({
      projectId: null, projectName: null, changes: false, agents: { claude: { files: false, changes: false, machine: true } },
      machine: { knowsYou: false, project: { id: t.shop.id, name: 'shop', suggests: false } },
    });
    expect(t.server.repo.getRun(asked.id)!.configSnapshot).toMatchObject({ machinePromptHash: MACHINE_PROMPT_HASH, projectPromptHash: PROJECT_PROMPT_HASH });
    expect(t.server.repo.getThread(thread)!.workspaceId).toBeNull();
    const [call] = t.of('direct');
    expect(toolsOf(call!)).toEqual(expect.arrayContaining(['workspace_run']));
    expect(call!.req.access).toMatchObject({ projectDir: null });
    expect(call!.req.access).not.toHaveProperty('files', true);
    expect(JSON.stringify([call!.system, call!.prompt])).not.toContain(t.projectDir);
    expect([t.stateOf(thread), t.isInside(thread)]).toEqual(['in', true]);
    expect(t.opened[0]).not.toHaveProperty('withoutProject');
  });

  it('may suggest changes only as long as the folder is open for them', async () => {
    const t = await boot();
    t.server.repo.setProjectChanges(t.shop.id, true);
    const thread = await t.withProject({ suggests: true });
    const suggests = async () => {
      const { id } = await ask(t, thread, 'claude', run('ls'));
      await t.finish(id);
      return t.accessOf(id).machine!.project!.suggests;
    };
    expect(await suggests()).toBe(true);
    t.server.repo.setProjectChanges(t.shop.id, false);
    expect(await suggests()).toBe(false);
  });

  it('never has a folder or a connection beside it', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const { repo } = t.server;
    const { id: connection } = connect(repo.db);
    for (const body of [{ workspaceId: t.shop.id }, { workspaceId: t.shop.id, changeFiles: true }]) {
      expect((await t.api(`/api/threads/${thread}`, 'PATCH', body)).status).toBe(409);
    }
    // Not even when a run asks for them, or when they stand in the conversation, whoever wrote that.
    repo.setProjectChanges(t.shop.id, true);
    const refused = { problem: 'machine_not_together' };
    const wants = { web: false, projectId: t.shop.id, changes: true, machine: true as const };
    await expect(t.start(thread, 'parallel', { selectedAgents: ['claude'], access: wants })).rejects.toMatchObject(refused);
    repo.updateThread(thread, { workspaceId: t.shop.id, changeFiles: true });
    await expect(ask(t, thread, 'claude', run('ls'))).rejects.toMatchObject(refused);
    expect(t.calls).toEqual([]);
    const machine = t.server.engine.machineHere(thread)!;
    expect(machine.project).toMatchObject({ name: 'shop' });
    const access = snapshotRunAccess({
      repo, adapters: t.server.adapters, config: t.server.config, agents: ['claude'], machine,
      thread: { webAccess: false, workspaceId: t.shop.id, changeFiles: true, connections: [connection] },
    });
    expect(access).toMatchObject({ projectId: null, changes: false, agents: { claude: { files: false, changes: false, machine: true } }, machine: { project: { id: t.shop.id } } });
    expect([access.connections, access.agents.claude!.connections]).toEqual([undefined, undefined]);
    const turn = resolveTurnAccess({ repo, adapters: t.server.adapters, config: t.server.config, snapshot: access, agent: 'claude', machineAgents: machine.agents });
    expect([turn!.machine, turn!.projectDir, turn!.connections]).toEqual([true, null, undefined]);
  });

  it('writes down in the answer what came back from the project', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const change = { kind: 'change_file' as const, detail: 'src/cart.ts', outcome: 'used' as const };
    t.s.brings = { changed: ['src/cart.ts'], failed: [], activity: [change], problem: null };
    const asked = await ask(t, thread, 'claude', run('ls'));
    await t.finish(asked.id);
    expect(answerOf(t, asked.id).activity).toEqual(expect.arrayContaining([change]));
  });
});

describe('whoever may not read files', () => {
  const lowered = async (state?: 'in' | 'lost') => {
    const t = await boot();
    const thread = await t.withProject();
    if (state) {
      await t.finish((await ask(t, thread, 'claude', run('ls'))).id);
      t.setState(thread, state);
      t.calls.length = 0;
    }
    t.limit('grok', NOT_FILES);
    return { t, thread };
  };

  it.each([undefined, 'in', 'lost'] as const)('is not let in by name, and that is said: %s', async (state) => {
    const { t, thread } = await lowered(state);
    for (const start of [() => ask(t, thread, 'grok', run('ls')), () => auto(t, thread, `@grok ${run('ls')}`)]) {
      const asked = await start();
      expect(await t.finish(asked.id)).toMatchObject({ status: 'completed', selectedAgents: ['grok'] });
      expect(t.accessOf(asked.id)?.machine).toBeUndefined();
      expect(t.notices(asked.id)).toEqual([KEPT_OUT]);
    }
    expect(t.calls.map(hadIt)).toEqual([false, false]);
  });

  it('is not chosen by Auto', async () => {
    const { t, thread } = await lowered();
    const asked = await auto(t, thread, 'Search X for what people say about this today.');
    await t.finish(asked.id);
    expect(asked.selectedAgents).toHaveLength(1);
    expect(asked.selectedAgents).not.toContain('grok');
    expect(hadIt(t.of('direct')[0]!)).toBe(true);
    // Without a project it is the one for this.
    const other = await auto(t, await t.withMachine('Another one'), 'Search X for what people say about this today.');
    await t.finish(other.id);
    expect(other.selectedAgents).toEqual(['grok']);
  });

  it('does not take over from one at its limit', async () => {
    const { t, thread } = await lowered();
    await t.lower({ withoutAgents: ['codex', 'antigravity'] });
    const claude = t.server.adapters.getAdapter('claude') as MockProviderAdapter;
    const code = async (where: string) => {
      t.server.adapters.resetCircuit('claude');
      claude.setFaultOptions({ failWithCode: 'CLI_SUBSCRIPTION_CAP', resetsAtMs: Date.now() + 60_000 });
      return t.finish((await auto(t, where, 'Fix this TypeScript function')).id);
    };
    expect(await code(thread)).toMatchObject({ status: 'failed', selectedAgents: ['claude'] });
    expect(await code(await t.withMachine('Another one'))).toMatchObject({ status: 'completed', selectedAgents: ['grok'] });
  });

  it('does its step in a Relay without it, and that is said', async () => {
    const { t, thread } = await lowered();
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('ls') });
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(t.of('relay').map((call) => [call.agent, hadIt(call)])).toEqual([['claude', true], ['grok', false]]);
    expect(t.notices(relay.id)).toEqual([KEPT_OUT]);
  });

  it('does not get back in by Retry', async () => {
    const t = await boot();
    const thread = await t.withProject();
    const asked = await ask(t, thread, 'grok', run('ls'));
    await t.finish(asked.id);
    t.limit('grok', NOT_FILES);
    await t.retry(answerOf(t, asked.id).id);
    expect(t.of('direct').map(hadIt)).toEqual([true, false]);
    expect(t.notices(asked.id)).toEqual([KEPT_OUT]);
    expect((await again(t, asked.id, { agentId: 'grok' })).status).toBe(202);
    await t.waitFor(() => t.of('direct').length === 3, 'the third answer');
    expect(hadIt(t.of('direct')[2]!)).toBe(false);
  });

  it('is out in the middle of an answer, and of a Relay', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.h.during = ({ agent }) => (agent === 'grok' ? (t.limit('grok', NOT_FILES), new Promise(() => {})) : undefined);
    const asked = await ask(t, thread, 'grok', run('ls'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'failed' });
    expect(answerOf(t, asked.id)).toMatchObject({ status: 'error', errorCode: 'MACHINE_ENDED' });

    t.limit('grok', READS);
    t.h.during = ({ agent }) => void (agent === 'claude' && t.limit('grok', NOT_FILES));
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('ls') });
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(t.of('relay').map((call) => [call.agent, hadIt(call)])).toEqual([['claude', true], ['grok', false]]);
    expect(t.notices(relay.id)).toEqual([KEPT_OUT]);
  });

  it('is let in again after Start fresh, once the project was taken out', async () => {
    const { t, thread } = await lowered('in');
    await t.server.machines.project.takeOut(thread);
    const out = await ask(t, thread, 'grok', run('ls'));
    await t.finish(out.id);
    expect(t.notices(out.id)).toEqual(['Grok answers without the workspace. “shop” was in it, and you have not let Grok read files. Start fresh lets it in.']);
    await t.server.machines.fresh(t.store.ofThread(thread)!.id);
    const fresh = await ask(t, thread, 'grok', run('ls'));
    await t.finish(fresh.id);
    expect(t.of('direct').map(hadIt)).toEqual([false, true]);
    expect(t.notices(fresh.id)).toEqual([]);
  });
});

it('whoever may suggest changes is asked first by Auto, when there is something to suggest to', async () => {
  const t = await boot();
  t.server.repo.setProjectChanges(t.shop.id, true);
  const chosenIn = async (thread: string) => {
    const asked = await auto(t, thread, 'Fix this TypeScript function');
    await t.finish(asked.id);
    return asked.selectedAgents;
  };
  const usual = await chosenIn(await t.withProject());
  const other = (['claude', 'grok', 'antigravity'] as const).find((id) => !usual.includes(id))!;
  t.limit(other, { files: true, changes: true });
  expect(await chosenIn(await t.withProject())).toEqual(usual);
  expect(await chosenIn(await t.withProject({ suggests: true }))).toEqual([other]);
});

describe('a folder that was taken off the list on the Mac', () => {
  it('takes the workspace from an answer that is being written', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.h.during = () => (t.server.repo.deleteProject(t.shop.id), new Promise(() => {}));
    const asked = await ask(t, thread, 'claude', run('ls'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'failed' });
    expect(answerOf(t, asked.id)).toMatchObject({ errorCode: 'MACHINE_ENDED' });
  });

  it('is not what the next question is about, and still nobody without the right to files gets in', async () => {
    const t = await boot();
    t.limit('grok', NOT_FILES);
    const thread = await t.withProject();
    await t.finish((await ask(t, thread, 'claude', run('ls'))).id);
    t.server.repo.deleteProject(t.shop.id);
    const other = await ask(t, thread, 'grok', run('ls'));
    await t.finish(other.id);
    expect(t.notices(other.id)).toEqual([KEPT_OUT]);
    const asked = await ask(t, thread, 'claude', run('ls'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'completed' });
    expect(t.of('direct').map(hadIt)).toEqual([true, false, true]);
    expect(t.accessOf(asked.id).machine).toEqual({ knowsYou: false });
    expect([t.stateOf(thread), t.isInside(thread)]).toEqual(['out', false]);
  });

  it('asks nothing when it has not gone in yet, until the owner wants the answer without it', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.server.repo.deleteProject(t.shop.id);
    const asked = await ask(t, thread, 'claude', run('ls'));
    expect(await t.finish(asked.id)).toMatchObject({ status: 'failed' });
    expect(answerOf(t, asked.id)).toMatchObject({ status: 'error', errorCode: 'MACHINE_ENDED', errorDetail: '“shop” was not found on your Mac, so it did not go in. Nothing was asked.' });
    expect(t.calls).toEqual([]);
    const { status, body } = await again(t, asked.id, { withoutProject: true });
    expect(status).toBe(202);
    expect(await t.finish(body.run.id)).toMatchObject({ status: 'completed' });
    expect(t.calls.map(hadIt)).toEqual([true]);
    expect(t.accessOf(body.run.id).machine).toEqual({ knowsYou: false });
  });
});

describe('an answer without the project', () => {
  it('works in the workspace, and the next question has the project again', async () => {
    const t = await boot();
    const thread = await t.withProject();
    await t.finish((await ask(t, thread, 'claude', run('ls'))).id);
    t.setState(thread, 'lost');
    const lost = await ask(t, thread, 'claude', run('ls'));
    expect(await t.finish(lost.id)).toMatchObject({ status: 'failed' });
    expect(answerOf(t, lost.id).errorDetail).toBe('The workspace is new, so “shop” is not in it any more. Nothing was asked.');

    const { body } = await again(t, lost.id, { withoutProject: true });
    expect(await t.finish(body.run.id)).toMatchObject({ status: 'completed' });
    expect(t.opened.at(-1)).toMatchObject({ withoutProject: true });
    expect(t.accessOf(body.run.id).machine).toEqual({ knowsYou: false });
    // Not one that repeats that run either.
    expect(choiceOf(t.accessOf(body.run.id))).not.toHaveProperty('withoutProject');
    await t.server.machines.project.change(thread, { putAgain: true });
    const next = await ask(t, thread, 'claude', run('ls'));
    await t.finish(next.id);
    expect(t.accessOf(next.id).machine).toMatchObject({ project: { name: 'shop' } });
    expect(t.opened.at(-1)).not.toHaveProperty('withoutProject');
  });

  it('is for a Relay everything from there on', async () => {
    const t = await boot();
    const thread = await t.withProject();
    t.h.during = ({ agent }) => void (agent === 'claude' && t.setState(thread, 'lost'));
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('ls') });
    expect(await t.finish(relay.id)).toMatchObject({ status: 'paused_on_error' });
    expect((await again(t, relay.id)).status).toBe(409);
    expect((await again(t, relay.id, { withoutProject: true })).status).toBe(202);
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(t.of('relay').map(({ agent }) => agent)).toEqual(['claude', 'grok']);
    expect(t.accessOf(relay.id).machine).toEqual({ knowsYou: false });
    expect(t.server.repo.getRun(relay.id)!.configSnapshot).not.toHaveProperty('projectPromptHash');
  });

  it('is what a run gets whose project was chosen after it was asked, but not a later try of it', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    let goOn = () => {};
    t.h.before = ({ agent }) => (agent === 'claude' ? new Promise((resolve) => (goOn = resolve)) : undefined);
    const relay = await t.start(thread, 'relay', { relayConfig, content: run('ls') });
    await t.waitFor(() => t.calls.length > 0, 'the first step');
    await t.server.machines.project.choose(thread, { project: t.shop.id, media: false, suggests: false });
    t.h.before = () => {};
    goOn();
    expect(await t.finish(relay.id)).toMatchObject({ status: 'completed' });
    expect(t.opened.map(({ withoutProject }) => withoutProject)).toEqual([undefined, true]);
    expect([t.stateOf(thread), t.isInside(thread)]).toEqual(['wanted', false]);

    const last = t.messages(relay.id, 'relay_step').at(-1)!;
    expect((await t.retry(last.id)).message).toMatchObject({ status: 'completed' });
    expect([t.stateOf(thread), t.isInside(thread)]).toEqual(['in', true]);
    expect(t.accessOf(relay.id).machine).toMatchObject({ project: { id: t.shop.id } });
  });
});

describe('a message left for later', () => {
  /** What the owner changes while the answer before it is written. */
  async function left(t: WithProjects, thread: string, meanwhile: () => unknown) {
    let finish = () => {};
    t.h.before = ({ prompt }) => (prompt.includes('FIRST') && !prompt.includes('LATER') ? new Promise((resolve) => (finish = resolve)) : undefined);
    const first = await ask(t, thread, 'claude', 'FIRST');
    await t.waitFor(() => t.calls.length > 0, 'the first question');
    const body = { id: 'wait-1', content: `LATER ${run('ls')}`, mode: 'parallel', routing: 'manual', selectedAgents: ['grok'], quality: 'fast', waitsFor: 'answer' };
    expect((await t.api(`/api/threads/${thread}/waiting`, 'POST', body)).status).toBe(202);
    await meanwhile();
    finish();
    await t.finish(first.id);
    const sentOf = () => t.server.repo.getRunByIdempotencyKey(thread, 'wait-1');
    const problem = async () => (await t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${thread}/waiting`)).body.waiting?.problem;
    await expect.poll(async () => Boolean(sentOf()) || Boolean(await problem()), { timeout: 8000 }).toBe(true);
    const sent = sentOf();
    if (sent) await t.finish(sent.id);
    return { sent, problem: sent ? undefined : await problem() };
  }

  it('is sent with the project that was there when it was written', async () => {
    const t = await boot();
    const { sent } = await left(t, await t.withProject(), () => {});
    expect(t.accessOf(sent!.id).machine).toMatchObject({ project: { id: t.shop.id } });
    expect(hadIt(t.of('direct', 'grok')[0]!)).toBe(true);
  });

  const changes: Record<string, (t: WithProjects, thread: string) => unknown> = {
    'another project was chosen': (t, thread) => t.server.machines.project.choose(thread, { project: t.blog.id, media: false, suggests: false }),
    'it was taken out': (t, thread) => t.server.machines.project.takeOut(thread),
    'changes come back from it now': (t, thread) => t.server.machines.project.change(thread, { suggests: true }),
  };
  it.each(Object.entries(changes))('stays unsent when %s', async (_what, change) => {
    const t = await boot();
    t.server.repo.setProjectChanges(t.shop.id, true);
    const thread = await t.withProject();
    expect(await left(t, thread, () => change(t, thread))).toEqual({ sent: undefined, problem: 'The project in the workspace was changed.' });
    expect(t.of('direct', 'grok')).toEqual([]);
  });

  it('stays unsent when a project was chosen, or its AI may not read files any more', async () => {
    const t = await boot();
    const thread = await t.withMachine();
    expect((await left(t, thread, () => t.server.machines.project.choose(thread, { project: t.shop.id, media: false, suggests: false }))).problem)
      .toBe('The project in the workspace was changed.');
    const other = await boot();
    const { sent, problem } = await left(other, await other.withProject(), () => other.limit('grok', NOT_FILES));
    expect([sent, problem]).toEqual([undefined, expect.stringContaining('Grok')]);
    expect(other.of('direct', 'grok')).toEqual([]);
  });
});
