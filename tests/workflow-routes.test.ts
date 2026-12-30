import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../src/server/index.js';
import { createPairingOffer } from '../src/server/security/auth.js';
import type { LibraryItem } from '../src/shared/library.js';
import type { RunAccessSnapshot } from '../src/shared/access.js';
import type { ProviderId, RunRecord } from '../src/shared/types.js';
import type { WorkflowView } from '../src/shared/workflows.js';
import { closeAll } from './engine-harness.js';
import { bootWorkflows, planOf, READERS, THREE, WRITE } from './workflow-harness.js';

type Workflows = Awaited<ReturnType<typeof bootWorkflows>>;
interface Answer {
  workflow: WorkflowView;
  error: { message: string; problem?: string };
}

afterEach(closeAll);

/** Puts something of the owner's own into the library, a workflow unless `rest` says otherwise. */
function own(t: Workflows, rest: Partial<LibraryItem> = {}) {
  const item: LibraryItem = {
    kind: 'workflow', id: 'mine', title: 'My readers', card: '', description: '', ask: 'What?', example: '', sample: '',
    needs: [], helps: [], prefer: [], text: '', steps: READERS, ...rest,
  };
  t.server.library.save(item.kind, 'mine', { item, note: rest.kind ? '' : 'NOTE_BAKERY' });
}

const begin = (t: Workflows, threadId: string, rest: Record<string, unknown> = {}) =>
  t.api<Answer>(`/api/threads/${threadId}/workflows`, 'POST', { id: 'w', workflowId: 'mine', question: 'LEASE fair?', agents: THREE, ...rest });

const PICTURE = {
  filename: 'page.png', mimeType: 'image/png', sizeBytes: 68,
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
};
const TEXT = { filename: 'list.csv', mimeType: 'text/plain', sizeBytes: 8, dataBase64: Buffer.from('apples;3').toString('base64') };

describe('beginning a workflow', () => {
  it('does it with the agents in the order that was shown, once for the same tap', async () => {
    const t = await bootWorkflows();
    own(t);
    const { id } = t.thread();
    const agents: ProviderId[] = ['antigravity', 'claude', 'grok'];
    const first = await begin(t, id, { agents });
    expect(first.status).toBe(202);
    expect(first.body.workflow).toMatchObject({ id: 'w', title: 'My readers', state: 'working', question: { text: 'LEASE fair?' } });
    expect(first.body.workflow.steps.map(({ seats }) => seats.map(({ agent }) => agent))).toEqual([['antigravity', 'claude'], ['grok']]);
    await t.until(id, 'done');
    expect((await begin(t, id, { agents })).body.workflow).toMatchObject({ id: 'w', state: 'done' });
    expect(t.view(id).runIds).toHaveLength(2);
    expect((await t.api<{ workflows: WorkflowView[] }>(`/api/threads/${id}`)).body.workflows).toEqual([t.view(id)]);
    expect(t.server.library.get('workflow', 'mine')!.lastUsedAt).not.toBeNull();
  });

  it.each(['write-check-finish', 'three-drafts', 'fresh-ideas'])('does %s, which comes with the app', async (workflowId) => {
    const t = await bootWorkflows();
    t.h.script = ({ system, agent }) => `RESULT_${/kind="step" name="([^"]+)"/.exec(system)?.[1]}_${agent}`;
    const { id } = t.thread();
    expect((await begin(t, id, { workflowId, agents: [...THREE, 'codex'] })).status).toBe(202);
    const { steps } = await t.until(id, 'done');
    expect(steps.every(({ state }) => state === 'done')).toBe(true);
    const writers = steps[0]!.seats.map(({ agent }) => agent);
    expect(new Set(writers).size).toBe(writers.length);
    expect(writers).not.toContain(steps[1]!.seats[0]!.agent);
  });

  it('copies the words of a role and the two lines of the owner', async () => {
    const t = await bootWorkflows();
    own(t, { kind: 'role', title: 'Strict', text: 'ROLE_WORDS', steps: undefined });
    own(t, { steps: [{ ...READERS[0]!, agents: 1, role: 'mine' }], speed: 'deep' });
    const { id } = t.thread();
    await begin(t, id);
    await t.until(id, 'done');
    const { system } = t.calls.find(({ phase }) => phase === 'direct')!;
    expect(system.indexOf('ROLE_WORDS')).toBeLessThan(system.indexOf('S_READ'));
    expect(system.indexOf('S_READ')).toBeLessThan(system.indexOf('NOTE_BAKERY'));
    expect(system.indexOf('ROLE_WORDS')).toBeGreaterThan(0);
    expect(t.server.repo.getRun(t.view(id).runIds[0]!)!.quality).toBe('deep');
  });

  it('refuses in words what cannot begin, and stores nothing', async () => {
    const t = await bootWorkflows();
    own(t, { title: 'Fresh pairs', minAgents: 2 });
    const { id } = t.thread();
    expect((await begin(t, 'none')).status).toBe(404);
    expect(await begin(t, id, { workflowId: 'other' })).toMatchObject({ status: 404, body: { error: { problem: 'gone' } } });
    expect(await begin(t, id, { question: ' ' })).toMatchObject({ status: 400, body: { error: { message: 'Write something first.' } } });
    const { id: elsewhere } = t.thread();
    t.workflows.begin('taken', elsewhere, planOf(READERS));
    expect(await begin(t, id, { id: 'taken' })).toMatchObject({
      status: 422,
      body: { error: { message: 'This workflow began in another conversation.' } },
    });
    await t.until(elsewhere, 'done', 'taken');
    t.calls.length = 0;
    t.only('grok');
    expect(await begin(t, id)).toMatchObject({
      status: 422,
      body: { error: { problem: 'too_few_agents', message: 'Fresh pairs needs 2 agents. Only Grok can answer now.' } },
    });
    t.only();
    expect(await begin(t, id)).toMatchObject({
      status: 422,
      body: { error: { problem: 'nobody_ready', message: 'No agent is ready to answer.' } },
    });
    expect(t.view(id)).toBeUndefined();
    expect(t.calls).toEqual([]);
  });

  it('takes whoever is ready when none of those that were shown is any more', async () => {
    const t = await bootWorkflows();
    own(t);
    t.only('grok');
    const { id } = t.thread();
    const { body } = await begin(t, id, { agents: ['claude'] });
    expect(body.workflow.steps[1]!.seats[0]!.agent).toBe('grok');
    await t.until(id, 'done');
  });

  it('is not begun beside another answer or another workflow, but ends one that waits', async () => {
    const t = await bootWorkflows();
    own(t);
    const { id } = t.thread();
    const read = t.hold('READ');
    await begin(t, id);
    await t.waitFor(() => read.isHeld, 'the readers');
    expect(await begin(t, id, { id: 'w2' })).toMatchObject({
      status: 409,
      body: { error: { problem: 'still_working', message: 'My readers is still at work here.' } },
    });
    read.go();
    await t.until(id, 'done');

    t.h.fail = (call) => t.isStep(call, 'COMPARE');
    await begin(t, id, { id: 'w2' });
    await t.until(id, 'stuck', 'w2');
    t.h.fail = () => false;
    expect((await begin(t, id, { id: 'w3' })).status).toBe(202);
    expect(t.view(id, 'w2').state).toBe('stopped');
    await t.until(id, 'done', 'w3');

    let go = () => {};
    t.h.before = () => new Promise<void>((resolve) => (go = resolve));
    const run = await t.start(id, 'parallel', { content: 'ASIDE', selectedAgents: ['claude'] });
    expect(await begin(t, id, { id: 'w4' })).toMatchObject({ status: 409 });
    await t.waitFor(() => t.asked().at(-1)?.reads.includes('ASIDE'), 'the question');
    go();
    await t.finish(run.id);
  });
});

describe('files and pictures', () => {
  it('a file reaches every step', async () => {
    const t = await bootWorkflows();
    own(t, { steps: WRITE });
    const { id } = t.thread();
    await begin(t, id, { attachments: [TEXT] });
    await t.until(id, 'done');
    expect(t.calls.filter(({ phase }) => phase === 'direct').map(({ prompt }) => prompt.includes('apples;3'))).toEqual([true, true, true]);
    expect(t.server.repo.listAttachmentsByThread(id)).toHaveLength(1);
  });

  it('a picture goes to agents that can look at it only, also when one steps in', async () => {
    const t = await bootWorkflows();
    own(t);
    const { adapters } = t.server;
    const getHealth = adapters.getHealth.bind(adapters);
    const sees = new Set<ProviderId>(['grok', 'codex']);
    vi.spyOn(adapters, 'getHealth').mockImplementation(async (agent, fresh) => {
      const health = await getHealth(agent, fresh);
      return { ...health, capabilities: { ...health.capabilities, supportsImages: sees.has(agent) } };
    });
    t.h.fail = (call) => t.isStep(call, 'COMPARE') && call.agent === 'codex';
    const { id } = t.thread();
    await begin(t, id, { attachments: [PICTURE], agents: ['claude', 'grok', 'codex'] });
    await t.until(id, 'done');
    expect(new Set(t.asked().map(({ agent }) => agent))).toEqual(sees);

    sees.clear();
    expect(await begin(t, id, { id: 'w2', attachments: [PICTURE] })).toMatchObject({
      status: 422,
      body: { error: { message: 'None of these agents can look at pictures.' } },
    });
  });
});

describe('what a workflow may use', () => {
  const accessOf = (run: RunRecord) => run.configSnapshot.access as RunAccessSnapshot;

  it('is what the conversation allows at its start, without file changes; less counts at once, more does not', async () => {
    const t = await bootWorkflows();
    own(t, { steps: WRITE });
    const { repo } = t.server;
    const { id } = t.openThread({ changeFiles: true });
    const [write, check] = [t.hold('WRITE'), t.hold('CHECK')];
    await begin(t, id);
    await t.waitFor(() => write.isHeld, 'the first part');
    const [first] = repo.listRuns(id, -1);
    expect(accessOf(first!)).toMatchObject({ web: true, changes: false, agents: { claude: { web: true, files: true, changes: false } } });

    await t.api(`/api/threads/${id}`, 'PATCH', { webAccess: false });
    write.go();
    await t.waitFor(() => check.isHeld, 'the check');
    expect(accessOf(repo.getActiveRun(id)!)).toMatchObject({ web: false, agents: { grok: { web: false, files: true } } });
    check.go();
    await t.until(id, 'done');

    await begin(t, id, { id: 'w2' });
    await t.api(`/api/threads/${id}`, 'PATCH', { webAccess: true });
    await t.until(id, 'done', 'w2');
    for (const runId of t.view(id, 'w2').runIds) expect(accessOf(repo.getRun(runId)!).agents.claude?.web ?? false).toBe(false);
    expect(t.server.repo.db.get('SELECT COUNT(*) AS n FROM change_sets')).toEqual({ n: 0 });
  });

  it('is about the folder that was chosen at its start, and not about another one', async () => {
    const t = await bootWorkflows();
    own(t, { steps: WRITE });
    const { repo } = t.server;
    const { id, workspaceId } = t.openThread();
    const other = path.join(t.root, 'garden');
    fs.mkdirSync(other);
    const { id: otherId } = repo.createProject({ name: 'Garden', path: other });
    const [write, check] = [t.hold('WRITE'), t.hold('CHECK')];
    await begin(t, id);
    await t.waitFor(() => write.isHeld, 'the first part');
    await t.api(`/api/threads/${id}`, 'PATCH', { workspaceId: otherId });
    write.go();
    await t.waitFor(() => check.isHeld, 'the check');
    await t.api(`/api/threads/${id}`, 'PATCH', { workspaceId });
    check.go();
    await t.until(id, 'done');
    const folders = t.view(id).runIds.map((runId) => accessOf(repo.getRun(runId)!).projectId);
    expect(folders).toEqual([workspaceId, null, workspaceId]);
  });
});

describe('an agent that costs money each time', () => {
  it('only takes part when the user has seen its name, and then nobody else does over a paid way', async () => {
    const t = await bootWorkflows();
    own(t);
    const { adapters, repo } = t.server;
    const transportOf = adapters.getConfiguredTransport.bind(adapters);
    vi.spyOn(adapters, 'getConfiguredTransport').mockImplementation((agent) => (agent === 'codex' ? 'api' : transportOf(agent)));
    t.h.fail = (call) => t.isStep(call, 'COMPARE') && call.agent === 'grok';
    const { id } = t.thread();
    const neverPaid = (workflow: string) =>
      t.view(id, workflow).runIds.map((runId) => (repo.getRun(runId)!.configSnapshot.extras as { neverPaid?: boolean }).neverPaid);

    await begin(t, id, { agents: ['claude', 'antigravity', 'grok'] });
    await t.until(id, 'done');
    expect(t.asked().map(({ agent }) => agent)).not.toContain('codex');
    expect(neverPaid('w')).toEqual([true, true, true]);

    await begin(t, id, { id: 'w2', agents: ['claude', 'antigravity', 'codex'] });
    await t.until(id, 'done', 'w2');
    expect(t.asked().at(-1)!.agent).toBe('codex');
    expect(neverPaid('w2')).toEqual([true, false]);
  });
});

describe('stopping and going on', () => {
  it('works by the numbers on the screen', async () => {
    const t = await bootWorkflows();
    own(t, { steps: WRITE });
    const { id } = t.thread();
    const check = t.hold('CHECK');
    await begin(t, id);
    await t.waitFor(() => check.isHeld, 'the check');
    const act = (body: unknown, workflow = 'w') => t.api<Answer>(`/api/workflows/${workflow}`, 'POST', body);
    expect((await act({ do: 'from', part: 1 })).status).toBe(409);
    expect((await act({ do: 'stop' })).body.workflow.state).toBe('stopped');
    check.go();
    expect((await act({ do: 'from', part: 3 })).status).toBe(422);
    expect((await act({ do: 'from', part: 0 })).status).toBe(400);
    expect((await act({ do: 'again' })).status).toBe(400);
    expect((await act({ do: 'stop' }, 'none')).status).toBe(404);
    expect((await act({ do: 'from', part: 2, agent: 'antigravity' })).body.workflow.steps[1]).toMatchObject({
      state: 'now',
      seats: [{ agent: 'antigravity', insteadOf: 'grok' }],
    });
    await t.until(id, 'done');
  });
});

describe('without a signed-in device', () => {
  it('nothing begins, stops or goes on', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-workflow-')));
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1', PORT: '0', AI_COLLAB_DATA_DIR: path.join(root, 'app/data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock', LOG_LEVEL: 'error', CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true, skipCaffeinate: true, skipStartupQr: true, skipSignalHandlers: true,
    });
    try {
      const { id } = server.repo.createThread();
      const send = (path: string, headers: Record<string, string>, body?: object) =>
        fetch(`${server.baseUrl}${path}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
        });
      const begin = { id: 'w', workflowId: 'write-check-finish', question: 'LEASE', agents: ['claude'] };
      const statuses = async (headers: Record<string, string> = {}) => [
        (await send(`/api/threads/${id}/workflows`, headers, begin)).status,
        (await send('/api/workflows/w', headers, { do: 'stop' })).status,
      ];
      expect(await statuses()).toEqual([401, 401]);
      expect(await statuses({ Authorization: `Bearer ${'a'.repeat(64)}` })).toEqual([401, 401]);

      const { pin } = createPairingOffer(server.repo, server.config);
      const paired = await send('/api/auth/pair', {}, { pin });
      const device = { Cookie: paired.headers.get('set-cookie')!.split(';')[0]! };
      const made = await send('/api/tokens', device, { label: 'Shortcuts', scopes: ['shortcuts:ask'] });
      const { token } = (await made.json()) as { token: string };
      expect(await statuses({ Authorization: `Bearer ${token}` })).toEqual([401, 401]);
      expect(server.workflows.view(id)).toEqual([]);

      expect(await statuses(device)).toEqual([202, 200]);
      expect((await send('/api/auth/logout', device)).status).toBe(200);
      expect(await statuses(device)).toEqual([401, 401]);
    } finally {
      await server.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
