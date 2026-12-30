import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError, ERROR_CODES } from '../src/shared/errors.js';
import type { StartRunOptions } from '../src/server/orchestrator/engine.js';
import type { ProviderId } from '../src/shared/types.js';
import { closeAll } from './engine-harness.js';
import { bootWorkflows, DRAFTS, planOf, READERS, SIDES, WRITE } from './workflow-harness.js';

type Workflows = Awaited<ReturnType<typeof bootWorkflows>>;

const roots: string[] = [];
const newRoot = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-workflow-')));
  roots.push(root);
  return root;
};

afterEach(async () => {
  await closeAll();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const askOne = async (t: Workflows, threadId: string, content: string, agent: ProviderId = 'claude') =>
  t.finish((await t.start(threadId, 'parallel', { content, selectedAgents: [agent] })).id);

describe('a workflow', () => {
  it('goes from part to part: the question once, and each step reads what it is meant to', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    await askOne(t, id, 'EARLIER');
    t.workflows.begin('w', id, planOf(READERS));
    await t.until(id, 'done');
    await askOne(t, id, 'and shorter?');

    const [, first, second, compare, later] = t.asked();
    for (const reader of [first, second]) {
      expect(reader).toMatchObject({ step: 'READ', hasQuestion: true, reads: ['EARLIER', 'PLAIN'] });
    }
    expect([first!.agent, second!.agent].sort()).toEqual(['claude', 'grok']);
    expect(compare).toEqual({ step: 'COMPARE', agent: 'antigravity', hasQuestion: true, reads: ['EARLIER', 'OUT_READ_claude', 'OUT_READ_grok', 'PLAIN'] });
    expect(later).toMatchObject({ step: '-', hasQuestion: true, reads: ['EARLIER', 'OUT_COMPARE_antigravity', 'PLAIN'] });
    expect(t.questions(id)).toBe(1);
    expect(t.view(id)).toMatchObject({
      state: 'done',
      problem: null,
      nextAgent: null,
      steps: [
        { title: 'Read', state: 'done', part: 1, seats: [{ agent: 'claude' }, { agent: 'grok' }] },
        { title: 'Compare', state: 'done', part: 2, seats: [{ agent: 'antigravity' }] },
      ],
    });
    expect(t.view(id).resultRunId).toBe(t.view(id).runIds[1]);
  });

  it('tells each step what stood before the question, and not what the other steps wrote unless it reads them', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    await askOne(t, id, 'EARLIER');
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'done');
    expect(t.asked().slice(1).map(({ step, reads }) => [step, reads])).toEqual([
      ['WRITE', ['EARLIER', 'PLAIN']],
      ['CHECK', ['EARLIER', 'OUT_WRITE_claude', 'PLAIN']],
      ['FINISH', ['EARLIER', 'OUT_CHECK_grok', 'OUT_WRITE_claude', 'PLAIN']],
    ]);
  });

  it('needs one agent only, which begins afresh each time', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(DRAFTS, ['claude']));
    await t.until(id, 'done');
    expect(t.asked().map(({ step, reads }) => [step, reads])).toEqual([
      ['WRITE', []],
      ['WRITE', []],
      ['WRITE', []],
      ['CHOOSE', ['OUT_WRITE_claude']],
    ]);
    const { prompt } = t.calls.findLast(({ phase }) => phase === 'direct')!;
    expect([...prompt.matchAll(/title="([^"]+)"/g)].map(([, title]) => title)).toEqual(['Write 1', 'Write 2', 'Write 3']);
    expect(t.questions(id)).toBe(1);
  });

  it('gives each side its own words in one run, and says that this is all of them', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(SIDES, undefined, { note: 'NOTE_BRITISH spelling' }));
    await t.until(id, 'done');
    expect(t.view(id).runIds).toHaveLength(2);
    const systems = t.calls.filter(({ phase }) => phase === 'direct').map(({ system }) => system);
    expect(systems.filter((system) => system.includes('S_FOR'))).toHaveLength(1);
    expect(systems.every((system) => !(system.includes('S_FOR') && system.includes('S_AGAINST')))).toBe(true);
    expect(systems.every((system) => system.includes('NOTE_BRITISH spelling'))).toBe(true);
  });

  it('hands a text whole to whoever wrote it', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'done');
    const [, , finish] = t.server.repo.listRuns(id, -1).reverse().map((run) => run.configSnapshot.extras as Record<string, unknown>);
    expect(finish!.reads).toMatchObject({
      conversation: true,
      results: [{ title: 'Write', agentId: 'claude', whole: true }, { title: 'Check', agentId: 'grok' }],
    });
    expect((finish!.reads as { results: object[] }).results[1]).not.toHaveProperty('whole');
    expect(finish).toMatchObject({ neverPaid: true, partOf: { workflow: 'w', part: 3, of: 3, title: 'My workflow' } });
  });

  it('says when something was too long to be passed on whole', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    const script = t.h.script;
    t.h.script = (call) => (t.isStep(call, 'READ') ? 'word '.repeat(12_000) : script(call));
    t.workflows.begin('w', id, planOf(READERS));
    expect((await t.until(id, 'done')).steps.map(({ shortened }) => shortened)).toEqual([undefined, ['Read 1', 'Read 2']]);
  });

  it('is told once, at its end, and in the open conversation at each change', async () => {
    const t = await bootWorkflows();
    await t.api('/api/push/subscribe', 'POST', { endpoint: 'https://web.push.apple.com/device-1', p256dh: 'key', auth: 'secret' });
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'done');
    await t.waitFor(() => t.pushes.length > 0, 'the message');
    expect(t.pushes.map(({ body }) => body)).toEqual(['Your workflow is ready.']);
    const events = t.server.repo.getEventsAfter(id, 0).filter(({ type }) => type === 'workflow.updated');
    expect(events.at(-1)!.payload).toEqual({ id: 'w', state: 'done' });
    expect(events.every(({ payload }) => Object.keys(payload).sort().join() === 'id,state')).toBe(true);
  });
});

describe('when an agent does not answer', () => {
  it('goes on with one of two readers, and tells whoever reads them', async () => {
    const t = await bootWorkflows();
    t.h.fail = (call) => t.isStep(call, 'READ') && call.agent === 'grok';
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(READERS));
    const { steps } = await t.until(id, 'done');
    expect(t.tries()).toEqual(['1.1 done', '2.2 done']);
    expect(steps[0]).toMatchObject({ state: 'done', seats: [{ agent: 'claude' }, { agent: 'grok', problem: 'agent_failed' }] });
    expect(t.calls.at(-1)!.system).toContain('"Read": 1 of 2');
  });

  it('gives only the side that is missing to somebody else, who has written neither', async () => {
    const t = await bootWorkflows();
    t.h.fail = (call) => t.isStep(call, 'AGAINST') && call.agent === 'grok';
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(SIDES));
    const { steps } = await t.until(id, 'done');
    expect(steps[1]!.seats).toEqual([{ agent: 'antigravity', insteadOf: 'grok', runId: expect.any(String) }]);
    expect(t.asked().filter(({ step }) => step === 'FOR')).toHaveLength(1);
    expect(t.asked().at(-1)).toMatchObject({ step: 'WEIGH', reads: ['OUT_AGAINST_antigravity', 'OUT_FOR_claude'] });
  });

  it('a text by a stand-in is checked by somebody else and finished by its writer', async () => {
    const t = await bootWorkflows();
    t.h.fail = (call) => t.isStep(call, 'WRITE') && call.agent === 'claude';
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    const { steps } = await t.until(id, 'done');
    const [write, check, finish] = steps.map(({ seats }) => seats[0]!);
    expect(write).toMatchObject({ agent: 'grok', insteadOf: 'claude' });
    expect(check!.agent).toBe('antigravity');
    expect(finish!.agent).toBe('grok');
    expect(finish).not.toHaveProperty('insteadOf');

    t.h.fail = () => false;
    t.workflows.act('w', { do: 'from', part: 1 });
    expect((await t.until(id, 'done')).steps.map(({ seats }) => seats[0]!.agent)).toEqual(['claude', 'antigravity', 'claude']);
  });

  it('counts an empty answer as none', async () => {
    const t = await bootWorkflows();
    const script = t.h.script;
    t.h.script = (call) => (t.isStep(call, 'CHECK') && call.agent === 'grok' ? ' ' : script(call));
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    expect((await t.until(id, 'done')).steps[1]!.seats[0]).toMatchObject({ agent: 'antigravity', insteadOf: 'grok' });
  });

  it('asks the only agent once more, but not when it is at its limit', async () => {
    const t = await bootWorkflows();
    t.only('claude');
    let times = 0;
    t.h.fail = (call) => t.isStep(call, 'CHECK') && (times += 1) === 1;
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE, ['claude']));
    await t.until(id, 'done');
    expect(times).toBe(2);

    const until = Date.now() + 3_600_000;
    t.h.before = (call) => {
      if (t.isStep(call, 'WRITE')) t.atLimit('claude', until);
    };
    const other = t.thread().id;
    t.workflows.begin('w2', other, planOf(WRITE, ['claude']));
    const { problem, nextAgent } = await t.until(other, 'stuck', 'w2');
    expect(problem).toEqual({ code: 'limit', agent: 'claude', untilMs: until });
    expect(nextAgent).toBeNull();
    expect(t.tries('w2')).toEqual(['1.1 done', '2.2 failed (limit)']);
  });

  it('waits for the user after two of them, says who could go on, and does with a tap', async () => {
    const t = await bootWorkflows();
    await t.api('/api/push/subscribe', 'POST', { endpoint: 'https://web.push.apple.com/device-1', p256dh: 'key', auth: 'secret' });
    t.atLimit('codex');
    t.h.fail = (call) => t.isStep(call, 'CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    const stuck = await t.until(id, 'stuck');
    expect(stuck).toMatchObject({
      part: 2,
      problem: { code: 'agent_failed', agent: 'antigravity' },
      nextAgent: 'claude',
      steps: [{ state: 'done' }, { state: 'failed' }, { state: 'next' }],
    });
    await t.waitFor(() => t.pushes.length > 0, 'the message');
    expect(t.pushes.map(({ body }) => body)).toEqual(['Your workflow stopped. Tap to go on.']);
    expect(t.workflows.isBusy(id)).toBe(false);

    t.h.fail = () => false;
    expect(t.workflows.act('w', { do: 'from', part: 2, agent: 'claude' }).state).toBe('working');
    await t.until(id, 'done');
    expect(t.asked().filter(({ step }) => step === 'WRITE')).toHaveLength(1);
    expect(t.view(id).steps[1]!.seats[0]).toMatchObject({ agent: 'claude', insteadOf: 'grok' });
    expect(t.questions(id)).toBe(1);
  });

  it('keeps what is done of a part that is tried again', async () => {
    const t = await bootWorkflows();
    t.h.fail = (call) => t.isStep(call, 'AGAINST');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(SIDES));
    await t.until(id, 'stuck');
    t.h.fail = () => false;
    t.workflows.act('w', { do: 'from', part: 1 });
    await t.until(id, 'done');
    expect(t.asked().filter(({ step }) => step === 'FOR')).toHaveLength(1);
    expect(t.view(id).steps[1]!.seats).toEqual([{ agent: 'grok', runId: expect.any(String) }]);
  });

  it('keeps the question where nobody could begin at all', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.only();
    t.workflows.begin('w', id, planOf(WRITE));
    expect(await t.until(id, 'stuck')).toMatchObject({ question: { text: 'LEASE fair?' }, runIds: [], problem: { code: 'limit' } });
    t.ready('grok');
    t.workflows.act('w', { do: 'from', part: 1 });
    expect(await t.until(id, 'done')).not.toHaveProperty('question');
    expect(t.questions(id)).toBe(1);
  });
});

/** Stops the app at one place of one part, as if it had been killed there. */
function killAt(t: Workflows, part: number, when: 'before' | 'after') {
  const state = { isDown: false };
  const { engine } = t.server;
  const startRun = engine.startRun.bind(engine);
  engine.startRun = async (options: StartRunOptions) => {
    if (options.extras?.partOf?.part !== part) return startRun(options);
    if (when === 'after') await t.finish((await startRun(options)).run.id);
    t.workflows.stop();
    state.isDown = true;
    throw new AppError({ code: ERROR_CODES.INTERNAL_ERROR, message: 'Down.', status: 503 });
  };
  return state;
}

describe('a restart', () => {
  it.each([1, 2, 3].flatMap((part) => [[part, 'before'] as const, [part, 'after'] as const]))(
    'at part %i, %s its run began: nothing is lost and nothing is asked twice',
    async (part, when) => {
      const root = newRoot();
      const before = await bootWorkflows({ root });
      const state = killAt(before, part, when);
      const { id } = before.thread();
      before.workflows.begin('w', id, planOf(WRITE));
      await before.waitFor(() => state.isDown, 'the end of the app');
      await before.close();

      const after = await bootWorkflows({ root });
      const { runIds, steps } = await after.until(id, 'done');
      expect(runIds).toHaveLength(3);
      expect(after.server.repo.listRuns(id, -1)).toHaveLength(3);
      expect(steps.map(({ seats }) => seats[0]!.agent)).toEqual(['claude', 'grok', 'claude']);
      expect(after.questions(id)).toBe(1);
      expect([...before.asked(), ...after.asked()]).toHaveLength(3);
    },
  );

  it('while one of two is still writing: a closed app is not taken for the owner stopping that one', async () => {
    const root = newRoot();
    let id = '';
    for (const time of [1, 2]) {
      const t = await bootWorkflows({ root });
      const asked: string[] = [];
      t.h.before = (call) => {
        if (!t.isStep(call, 'READ')) return undefined;
        asked.push(call.agent);
        return call.agent === 'grok' ? new Promise(() => {}) : undefined;
      };
      if (time === 1) {
        id = t.thread().id;
        t.workflows.begin('w', id, planOf(READERS));
      }
      await t.waitFor(() => asked.includes('grok'), 'the second reader');
      if (time === 1) await t.waitFor(() => t.server.repo.listMessages(id).some((m) => m.content === 'OUT_READ_claude'), 'the first reader');
      await t.close();
    }
    const last = await bootWorkflows({ root });
    const { steps } = await last.until(id, 'done');
    expect(steps[0]!.seats).toMatchObject([{ agent: 'claude' }, { agent: 'grok', problem: 'cut_off' }]);
  });

  it('while a part is being written: that part once more, and after the second time it is up to the user', async () => {
    const root = newRoot();
    const { id, stopInCheck } = await (async () => {
      const t = await bootWorkflows({ root });
      const { id } = t.thread();
      t.workflows.begin('w', id, planOf(WRITE));
      const stopInCheck = async (one: Workflows) => {
        const check = one.hold('CHECK');
        await one.waitFor(() => check.isHeld, 'the check');
        await one.close();
      };
      await stopInCheck(t);
      return { id, stopInCheck };
    })();

    const second = await bootWorkflows({ root });
    await stopInCheck(second);
    const third = await bootWorkflows({ root });
    expect((await third.until(id, 'stuck')).problem).toEqual({ code: 'cut_off' });
    expect(third.tries()).toEqual(['1.1 done', '2.2 failed (cut_off)', '2.3 failed (cut_off)']);
    third.workflows.act('w', { do: 'from', part: 2 });
    await third.until(id, 'done');
    expect(third.questions(id)).toBe(1);
  });

  it('brings back only the reader that was cut off', async () => {
    const root = newRoot();
    const before = await bootWorkflows({ root });
    let isHeld = false;
    before.h.before = (call) =>
      before.isStep(call, 'READ') && call.agent === 'grok' ? new Promise(() => (isHeld = true)) : undefined;
    const { id } = before.thread();
    before.workflows.begin('w', id, planOf(READERS));
    const isClaudeDone = () =>
      before.server.repo.listMessages(id).some((m) => m.agentId === 'claude' && m.status === 'completed');
    await before.waitFor(() => isHeld && isClaudeDone(), 'the first reader');
    await before.close();

    const after = await bootWorkflows({ root });
    await after.until(id, 'done');
    expect(after.asked()).toMatchObject([
      { step: 'READ', agent: 'grok' },
      { step: 'COMPARE', reads: ['OUT_READ_claude', 'OUT_READ_grok'] },
    ]);
  });
});

describe('what the user does meanwhile', () => {
  it('stop ends it at once, and it goes on from there or from an earlier step', async () => {
    const t = await bootWorkflows();
    const check = t.hold('CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.waitFor(() => check.isHeld, 'the check');
    expect(t.workflows.act('w', { do: 'stop' })).toMatchObject({ state: 'stopped', problem: { code: 'stopped' } });
    await t.waitFor(() => !t.server.repo.getActiveRun(id), 'the end of the answer');
    expect(t.view(id).steps.map(({ state }) => state)).toEqual(['done', 'failed', 'next']);
    expect(t.workflows.act('w', { do: 'stop' }).state).toBe('stopped');

    check.go();
    t.workflows.act('w', { do: 'from', part: 2 });
    await t.until(id, 'done');
    expect(t.asked().map(({ step }) => step)).toEqual(['WRITE', 'CHECK', 'CHECK', 'FINISH']);
  });

  it('stopping the answer that is being written stops the workflow', async () => {
    const t = await bootWorkflows();
    const check = t.hold('CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.waitFor(() => check.isHeld, 'the check');
    await t.server.engine.stopRun(t.server.repo.getActiveRun(id)!.id);
    await t.until(id, 'stopped');
    expect(t.asked()).toHaveLength(2);
  });

  it('stopping the only one at a step stops the workflow, and of two the other one goes on', async () => {
    const t = await bootWorkflows();
    const stopClaude = async (id: string, name: string, title: string) => {
      const step = t.hold(name);
      await t.waitFor(() => step.isHeld, title);
      await t.api(`/api/runs/${t.server.repo.getActiveRun(id)!.id}/stop`, 'POST', { agentId: 'claude' });
      step.go();
    };
    const alone = t.thread().id;
    t.workflows.begin('w', alone, planOf(WRITE));
    await stopClaude(alone, 'WRITE', 'the text');
    expect(await t.until(alone, 'stopped')).toMatchObject({ problem: { code: 'stopped' }, nextAgent: null });
    expect(t.asked()).toHaveLength(1);

    const together = t.thread().id;
    t.workflows.begin('w2', together, planOf(READERS));
    await stopClaude(together, 'READ', 'the readers');
    const { steps } = await t.until(together, 'done', 'w2');
    expect(steps[0]!.seats).toMatchObject([{ agent: 'claude', problem: 'stopped' }, { agent: 'grok' }]);
  });

  it('a stop between two parts leaves no answer behind that nobody waits for', async () => {
    const t = await bootWorkflows();
    const { engine } = t.server;
    const startRun = engine.startRun.bind(engine);
    engine.startRun = async (options) => {
      if (options.extras?.partOf?.part === 2) t.workflows.act('w', { do: 'stop' });
      return startRun(options);
    };
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'stopped');
    await t.waitFor(() => t.view(id).runIds.length === 2 && !t.server.repo.getActiveRun(id), 'the end of the answer');
    expect(t.view(id).state).toBe('stopped');
    expect(t.server.repo.listRuns(id, -1)).toHaveLength(2);
  });

  it('again from step 2: a later question reads the newest result only', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'done');
    const script = t.h.script;
    t.h.script = (call) => script(call)?.replace('OUT', 'OUT2');
    t.workflows.act('w', { do: 'from', part: 2 });
    expect(t.view(id).steps.map(({ state }) => state)).toEqual(['done', 'now', 'next']);
    const { runIds } = await t.until(id, 'done');
    expect(runIds).toHaveLength(5);
    await askOne(t, id, 'ASIDE');
    expect(t.asked().at(-1)!.reads).toEqual(['ASIDE', 'OUT2_FINISH_claude']);
    expect(t.questions(id)).toBe(1);
  });

  it('again, and stopped on the way: the finished text from before is still there, and later questions read it', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    const { resultRunId, ...first } = await t.until(id, 'done');
    expect(first).not.toHaveProperty('earlier');

    const finish = t.hold('FINISH');
    expect(t.workflows.act('w', { do: 'from', part: 2 }).earlier).toEqual([{ agent: 'claude', runId: resultRunId }]);
    await t.waitFor(() => finish.isHeld, 'the last step');
    expect(t.workflows.act('w', { do: 'stop' })).toMatchObject({ resultRunId: null, earlier: [{ runId: resultRunId }] });
    await t.waitFor(() => !t.server.repo.getActiveRun(id), 'the end of the answer');
    await askOne(t, id, 'ASIDE');
    expect(t.asked().at(-1)!.reads).toEqual(['ASIDE', 'OUT_FINISH_claude']);
    const text = await (await fetch(`${t.server.baseUrl}/api/threads/${id}/export`)).text();
    expect(text).toMatch(/### Answer · Claude[^#]*OUT_FINISH_claude/);

    finish.go();
    t.workflows.act('w', { do: 'from', part: 3 });
    const again = await t.until(id, 'done');
    expect(again.resultRunId).not.toBe(resultRunId);
    expect(again.earlier).toEqual([{ agent: 'claude', runId: resultRunId }]);
  });

  it('a question in between is waited for and not read', async () => {
    const t = await bootWorkflows();
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.until(id, 'done');
    let go = () => {};
    t.h.before = (call) => (call.prompt.includes('ASIDE') ? new Promise<void>((resolve) => (go = resolve)) : undefined);
    const aside = await t.start(id, 'parallel', { content: 'ASIDE', selectedAgents: ['grok'] });
    t.workflows.act('w', { do: 'from', part: 2 });
    await t.waitFor(() => t.tries().at(-1) === '2.4 starting', 'the part');
    expect(t.view(id).steps[1]).toMatchObject({ state: 'now', seats: [{ runId: null }] });
    go();
    await t.finish(aside.id);
    await t.until(id, 'done');
    expect(t.asked().slice(-2).map(({ step, reads }) => [step, reads.includes('ASIDE')])).toEqual([['CHECK', false], ['FINISH', false]]);
  });

  it('a message that waits is sent after the last part', async () => {
    const t = await bootWorkflows();
    const write = t.hold('WRITE');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.waitFor(() => write.isHeld, 'the first part');
    const later = { id: 'm1', content: 'ASIDE', waitsFor: 'answer', agents: [], mode: 'parallel', routing: 'manual', selectedAgents: ['claude'] };
    expect((await t.api(`/api/threads/${id}/waiting`, 'POST', later)).status).toBe(202);
    write.go();
    await t.waitFor(() => t.asked().some(({ step }) => step === '-'), 'the message');
    expect(t.asked().map(({ step }) => step)).toEqual(['WRITE', 'CHECK', 'FINISH', '-']);
  });

  it('a note reaches every part after the one that is being written', async () => {
    const t = await bootWorkflows();
    const write = t.hold('WRITE');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.waitFor(() => write.isHeld, 'the first part');
    await t.server.engine.interject(t.server.repo.getActiveRun(id)!.id, 'NOTE_POLITE', 'steer');
    write.go();
    await t.until(id, 'done');
    expect(t.asked().map(({ reads }) => reads.includes('NOTE_POLITE'))).toEqual([false, true, true]);
  });

  it('deleting the conversation takes the workflow along', async () => {
    const t = await bootWorkflows();
    const check = t.hold('CHECK');
    const { id } = t.thread();
    t.workflows.begin('w', id, planOf(WRITE));
    await t.waitFor(() => check.isHeld, 'the check');
    expect((await t.api(`/api/threads/${id}`, 'DELETE')).status).toBe(200);
    check.go();
    expect(t.server.repo.db.get('SELECT COUNT(*) AS n FROM workflow_runs')).toEqual({ n: 0 });
    expect(t.server.repo.db.get('SELECT COUNT(*) AS n FROM workflow_tries')).toEqual({ n: 0 });
    expect(t.asked()).toHaveLength(2);
  });
});
