import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunAccessSnapshot } from '../src/shared/access.js';
import type { ProviderId, RunRecord } from '../src/shared/types.js';
import { bootEngine, closeAll } from './engine-harness.js';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const PAIR: ProviderId[] = ['claude', 'grok'];
const access = (run: RunRecord) => run.configSnapshot.access as RunAccessSnapshot;

afterEach(closeAll);

type Engine = Awaited<ReturnType<typeof bootEngine>>;

async function again(t: Engine, runId: string, body: unknown = {}) {
  const res = await t.api<{ run: RunRecord; error?: { message: string } }>(
    `/api/runs/${runId}/again`,
    'POST',
    body,
  );
  return { status: res.status, run: res.body.run, error: res.body.error?.message };
}

/** Sends a question the way the message box does, pictures included. */
async function ask(t: Engine, threadId: string, body: Record<string, unknown>): Promise<RunRecord> {
  const res = await t.api<{ run: RunRecord }>(`/api/threads/${threadId}/runs`, 'POST', body);
  expect(res.status).toBe(202);
  return res.body.run;
}

/** Holds an agent's step until the run is stopped. */
function holdStep(t: Engine, phase: string): void {
  t.h.before = (call) => (call.phase === phase ? new Promise(() => {}) : undefined);
}

async function stopDuring(t: Engine, runId: string, phase: Parameters<Engine['of']>[0]): Promise<void> {
  await t.waitFor(() => t.of(phase).length > 0, phase);
  await t.api(`/api/runs/${runId}/stop`, 'POST', {});
  await t.finish(runId);
  t.h.before = () => {};
}

describe('trying a stopped or failed run again', () => {
  it('asks the same team the same question, with the same quality, web, folder and pictures', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    holdStep(t, 'plan');
    const first = await ask(t, thread.id, {
      content: '@claude @grok Plan the party.',
      mode: 'collaborate',
      routing: 'manual',
      selectedAgents: ['claude', 'grok', 'antigravity'],
      quality: 'deep',
      attachments: [{ filename: 'street.png', mimeType: 'image/png', sizeBytes: 8, dataBase64: PNG }],
    });
    await stopDuring(t, first.id, 'plan');
    // What the conversation has switched on now is meant for the next question.
    t.server.repo.updateThread(thread.id, { webAccess: false, workspaceId: null, planCheck: 'never' });

    const { status, run } = await again(t, first.id);
    expect(status).toBe(202);
    expect(run.id).not.toBe(first.id);
    expect(run).toMatchObject({
      mode: 'collaborate',
      quality: 'deep',
      selectedAgents: t.server.repo.getRun(first.id)!.selectedAgents,
    });
    expect(access(run)).toEqual(access(t.server.repo.getRun(first.id)!));
    expect(access(run)).toMatchObject({ web: true, projectName: 'Corner shop' });
    expect((await t.finish(run.id)).status).toBe('completed');

    const { repo } = t.server;
    expect(repo.getMessage(run.triggerMsgId!)!.content).toBe('@claude @grok Plan the party.');
    const [before] = repo.listAttachmentsByMessage(first.triggerMsgId!);
    const [copy] = repo.listAttachmentsByMessage(run.triggerMsgId!);
    expect(copy).toMatchObject({ filename: 'street.png', mimeType: 'image/png' });
    expect(copy!.storagePath).not.toBe(before!.storagePath);
    expect(fs.readFileSync(copy!.storagePath)).toEqual(fs.readFileSync(before!.storagePath));
    expect(t.of('plan').at(-1)!.req.attachments).toHaveLength(1);
  });

  it('never allows more than the owner allows now', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    t.h.fail = (call) => call.phase === 'draft';
    const first = await t.start(thread.id, 'council', { selectedAgents: PAIR });
    expect((await t.finish(first.id)).status).toBe('failed');
    t.h.fail = () => false;
    t.server.repo.setAccessLimit('claude', { web: false, files: false, changes: false });

    const { run } = await again(t, first.id);
    expect(run).toMatchObject({ mode: 'council', selectedAgents: PAIR });
    expect(access(run).agents.claude).toEqual({ web: false, files: false, changes: false });
    expect(access(run).agents.grok).toEqual(access(first).agents.grok);
    expect((await t.finish(run.id)).status).toBe('completed');
  });

  it('works for a team that a restart cut off', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    holdStep(t, 'subtask');
    const first = await t.start(thread.id, 'collaborate');
    await t.waitFor(() => t.of('subtask').length > 0, 'the parts');
    const next = await bootEngine({ root: t.root });
    expect(next.server.repo.getRun(first.id)!.status).toBe('interrupted');
    const { status, run } = await again(next, first.id);
    expect(status).toBe(202);
    expect(run).toMatchObject({ mode: 'collaborate', selectedAgents: first.selectedAgents });
    expect((await next.finish(run.id)).status).toBe('completed');
  });

  it('lets a relay go on after its last finished step', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const relayConfig = [
      { agentId: 'claude' as const, role: 'Writer' },
      { agentId: 'grok' as const, role: 'Checker' },
      { agentId: 'antigravity' as const, role: 'Editor' },
    ];
    t.h.before = (call) => (call.agent === 'grok' ? new Promise(() => {}) : undefined);
    const first = await t.start(thread.id, 'relay', { relayConfig });
    await t.waitFor(() => t.of('relay', 'grok').length > 0, 'the second step');
    await t.api(`/api/runs/${first.id}/stop`, 'POST', {});
    expect((await t.finish(first.id)).status).toBe('aborted');
    t.h.before = () => {};

    const { status, run } = await again(t, first.id);
    expect(status).toBe(202);
    expect(run).toMatchObject({ id: first.id, status: 'running' });
    expect((await t.finish(first.id)).status).toBe('completed');
    expect(t.of('relay').map((c) => c.agent)).toEqual(['claude', 'grok', 'grok', 'antigravity']);
    expect(t.of('relay', 'grok').at(-1)!.prompt).toContain('RELAY_claude');
    expect(t.of('relay', 'antigravity')[0]!.prompt).toContain('RELAY_grok');
  });

  it('keeps a step left out that the owner had left out of the relay', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const relayConfig = [
      { agentId: 'claude' as const, role: 'Writer' },
      { agentId: 'grok' as const, role: 'Checker' },
      { agentId: 'antigravity' as const, role: 'Editor' },
    ];
    t.h.fail = (call) => call.agent === 'grok';
    const first = await t.start(thread.id, 'relay', { relayConfig });
    expect((await t.finish(first.id)).status).toBe('paused_on_error');
    holdStep(t, 'relay');
    await t.api(`/api/runs/${first.id}/relay-resume`, 'POST', { action: 'skip' });
    await t.waitFor(() => t.of('relay', 'antigravity').length > 0, 'the third step');
    await t.api(`/api/runs/${first.id}/stop`, 'POST', {});
    await t.finish(first.id);
    t.h.before = () => {};

    await again(t, first.id);
    expect((await t.finish(first.id)).status).toBe('completed_degraded');
    expect(t.of('relay', 'grok')).toHaveLength(1);
    expect(t.of('relay', 'antigravity')).toHaveLength(2);
  });

  it('starts nothing for an answer that is finished or while another one is written', async () => {
    const t = await bootEngine();
    const thread = t.thread();
    const done = await t.start(thread.id, 'council', { selectedAgents: PAIR });
    await t.finish(done.id);
    expect(await again(t, done.id)).toMatchObject({
      status: 409,
      error: 'Only something that was stopped or failed can be tried again.',
    });

    t.h.fail = () => true;
    const failed = await ask(t, thread.id, {
      content: 'And now?',
      mode: 'council',
      selectedAgents: PAIR,
      attachments: [{ filename: 'a.png', mimeType: 'image/png', sizeBytes: 8, dataBase64: PNG }],
    });
    await t.finish(failed.id);
    t.h.fail = () => false;
    holdStep(t, 'draft');
    const busy = await t.start(thread.id, 'council', { selectedAgents: PAIR });
    expect((await again(t, failed.id)).status).toBe(409);
    expect(fs.readdirSync(t.server.config.paths.attachmentsDir)).toHaveLength(1);
    await t.api(`/api/runs/${busy.id}/stop`, 'POST', {});
    await t.finish(busy.id);
    expect((await again(t, 'no-such-run')).status).toBe(404);
  });
});

describe('asking another agent', () => {
  it('asks only that agent, whoever the text names', async () => {
    const t = await bootEngine();
    const thread = t.openThread();
    const first = await t.start(thread.id, 'collaborate', {
      content: '@claude @antigravity Plan the party.',
      selectedAgents: ['claude', 'antigravity'],
    });
    await t.finish(first.id);
    const { status, run } = await again(t, first.id, { agentId: 'grok' });
    expect(status).toBe(202);
    expect(run).toMatchObject({ mode: 'parallel', selectedAgents: ['grok'] });
    expect(access(run)).toMatchObject({ web: true, projectName: 'Corner shop' });
    await t.finish(run.id);
    expect(t.of('direct').map((c) => c.agent)).toEqual(['grok']);
    expect((await again(t, first.id, { agentId: 'nobody' })).status).toBe(400);
  });
});
