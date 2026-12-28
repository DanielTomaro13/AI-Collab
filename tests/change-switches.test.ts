import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessOverview, RunAccessSnapshot } from '../src/shared/access.js';
import { AppError, ERROR_CODES, type ApiErrorEnvelope } from '../src/shared/errors.js';
import { PROVIDER_IDS, type ProviderId, type RouteDecision, type RunRecord, type ThreadRecord } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import { NO_CHANGES } from '../src/server/changes/none.js';
import type { ProjectRecord } from '../src/server/db/repo.js';
import { classifyHeuristic } from '../src/server/orchestrator/router.js';
import { bootEngine, closeAll } from './engine-harness.js';

type Server = Awaited<ReturnType<typeof bootEngine>>;
type Reply = { thread: ThreadRecord } & ApiErrorEnvelope;

const all = { web: true, files: true, changes: true };
const access = (run: RunRecord) => run.configSnapshot.access as RunAccessSnapshot;

/** A server whose agents can all suggest changes, ChatGPT without opening files itself. */
async function boot(may: readonly ProviderId[] = ['claude'], env?: Record<string, string>) {
  const t = await bootEngine({ env });
  const { repo, adapters } = t.server;
  for (const id of PROVIDER_IDS) {
    Object.assign(adapters.getCapabilities(id), { access: { ...all, files: id !== 'codex' } });
    repo.setAccessLimit(id, { ...all, changes: may.includes(id) });
  }
  const shop = repo.createProject({ name: 'shop', path: t.projectDir });
  repo.setProjectChanges(shop.id, true);
  const blogDir = path.join(t.root, 'blog');
  fs.mkdirSync(blogDir);
  const blog = repo.createProject({ name: 'blog', path: blogDir });
  repo.setProjectChanges(blog.id, true);
  const thread = (input: Partial<ThreadRecord> = {}) =>
    t.thread({ workspaceId: shop.id, changeFiles: true, ...input });
  return { ...t, repo, shop, blog, thread };
}

/** Changes to one file of the folder that wait for the owner. */
function addWaiting(t: Server, threadId: string, folder: ProjectRecord): void {
  const { db } = t.server.repo;
  db.run(
    `INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, created_at)
     VALUES (?, ?, 'r', ?, ?, 'open', 1)`,
    `set-${threadId}`, threadId, folder.path, folder.name,
  );
  db.run(
    "INSERT INTO changed_files (set_id, path, kind, after_text, digest) VALUES (?, 'a.js', 'new', 'x', 'd')",
    `set-${threadId}`,
  );
  // The rule of the service, for as long as nothing implements it.
  vi.spyOn(NO_CHANGES, 'assertMayUse').mockImplementation((id, project) => {
    const other = db.get(
      "SELECT 1 FROM change_sets WHERE thread_id = ? AND status = 'open' AND folder_path <> ?", id, project.path,
    );
    if (other) throw new AppError({ code: ERROR_CODES.CHANGES_WAITING, message: 'Changes are still waiting.', status: 409 });
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

describe('the limit of an agent', () => {
  it('has a third switch that is off, and changes one switch at a time', async () => {
    const t = await bootEngine();
    const limitOf = (body: AccessOverview, id: ProviderId) => body.agents.find((a) => a.provider === id)!.limit;
    const before = (await t.api<AccessOverview>('/api/access')).body;
    for (const id of PROVIDER_IDS) expect(limitOf(before, id).changes, id).toBe(false);

    const on = await t.api<AccessOverview>('/api/access/grok', 'PUT', { changes: true });
    expect(limitOf(on.body, 'grok')).toEqual({ web: true, files: true, changes: true });
    expect(limitOf(on.body, 'claude')).toEqual({ web: true, files: true, changes: false });
    const web = await t.api<AccessOverview>('/api/access/grok', 'PUT', { web: false });
    expect(limitOf(web.body, 'grok')).toEqual({ web: false, files: true, changes: true });
    expect((await t.api('/api/access/grok', 'PUT', { changes: 'yes' })).status).toBe(400);
  });

  it('is shown with what the agent can do, who gets texts, and which folders are open', async () => {
    const t = await boot();
    t.repo.setProjectChanges(t.blog.id, false);
    const { body } = await t.api<AccessOverview>('/api/access');
    expect(body.agents.map((a) => [a.provider, a.supported.changes, a.text ?? false])).toEqual(
      PROVIDER_IDS.map((id) => [id, true, id === 'codex']),
    );
    expect(body.projects).toEqual([
      { id: t.blog.id, name: 'blog', available: true, changes: false },
      { id: t.shop.id, name: 'shop', available: true, changes: true },
    ]);
    expect(JSON.stringify(body)).not.toContain(t.root);
  });
});

describe('the switch of a conversation', () => {
  it('needs a folder that is open for changes', async () => {
    const t = await boot();
    t.repo.setProjectChanges(t.blog.id, false);
    const { id } = t.server.repo.createThread();
    const refused = async (body: Record<string, unknown>, route = `/api/threads/${id}`, method = 'PATCH') => {
      const res = await t.api<Reply>(route, method, body);
      return [res.status, res.body.error?.code];
    };
    expect(await refused({ changeFiles: true })).toEqual([400, 'VALIDATION_ERROR']);
    expect(await refused({ changeFiles: true, workspaceId: t.blog.id })).toEqual([409, 'CHANGES_CLOSED']);
    expect(await refused({ changeFiles: true }, '/api/threads', 'POST')).toEqual([400, 'VALIDATION_ERROR']);
    expect(await refused({ changeFiles: true, workspaceId: t.blog.id }, '/api/threads', 'POST')).toEqual([
      409, 'CHANGES_CLOSED',
    ]);
    expect(t.repo.getThread(id)).toMatchObject({ workspaceId: null, changeFiles: false });

    const closed = await t.api<Reply>(`/api/threads/${id}`, 'PATCH', { changeFiles: true, workspaceId: t.blog.id });
    expect(closed.body.error).toMatchObject({
      message: '“blog” is closed for changes. Allow it on the Mac.',
      actionHint: 'Run `npm run projects -- changes blog on` on your Mac.',
    });

    const patched = await t.api<Reply>(`/api/threads/${id}`, 'PATCH', { workspaceId: t.shop.id });
    expect(patched.body.thread.changeFiles).toBe(false);
    expect((await t.api<Reply>(`/api/threads/${id}`, 'PATCH', { changeFiles: true })).body.thread.changeFiles).toBe(true);
    const created = await t.api<Reply>('/api/threads', 'POST', { workspaceId: t.shop.id, changeFiles: true });
    expect(created.body.thread).toMatchObject({ workspaceId: t.shop.id, changeFiles: true });
    expect(t.repo.getThread(created.body.thread.id)!.changeFiles).toBe(true);
  });

  it('goes off with another folder, with none, and when the folder is removed', async () => {
    const t = await boot();
    const patch = async (thread: ThreadRecord, body: Record<string, unknown>) =>
      (await t.api<Reply>(`/api/threads/${thread.id}`, 'PATCH', body)).body.thread;
    expect((await patch(t.thread(), { workspaceId: t.blog.id })).changeFiles).toBe(false);
    expect((await patch(t.thread(), { workspaceId: null })).changeFiles).toBe(false);
    expect((await patch(t.thread(), { workspaceId: t.shop.id, webAccess: true })).changeFiles).toBe(true);
    expect((await patch(t.thread(), { title: 'Another name', pinned: true })).changeFiles).toBe(true);
    // Said together with the new folder, it counts for that one.
    expect((await patch(t.thread(), { workspaceId: t.blog.id, changeFiles: true })).changeFiles).toBe(true);
    const thread = t.thread();
    t.repo.deleteProject(t.shop.id);
    expect(t.repo.getThread(thread.id)).toMatchObject({ workspaceId: null, changeFiles: false });
  });

  it('does not come on while changes to another folder wait', async () => {
    const t = await boot();
    const thread = t.thread({ workspaceId: t.blog.id, changeFiles: false });
    addWaiting(t, thread.id, t.shop);
    const route = `/api/threads/${thread.id}`;
    const refused = await t.api<Reply>(route, 'PATCH', { changeFiles: true, webAccess: true });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: 'CHANGES_WAITING' } } });
    expect(t.repo.getThread(thread.id)).toMatchObject({ changeFiles: false, webAccess: false });
    // Everything else can still be changed, and the folder of the changes can be chosen again.
    expect((await t.api(route, 'PATCH', { webAccess: true })).status).toBe(200);
    expect((await t.api(route, 'PATCH', { workspaceId: t.shop.id, changeFiles: true })).status).toBe(200);
  });

  it('stays on when the folder is closed later, and then does nothing', async () => {
    const t = await boot();
    const thread = t.thread();
    t.repo.setProjectChanges(t.shop.id, false);
    const patched = await t.api<Reply>(`/api/threads/${thread.id}`, 'PATCH', { changeFiles: true, webAccess: true });
    expect(patched.body.thread).toMatchObject({ changeFiles: true, webAccess: true });
    const run = await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(access(run)).toMatchObject({ projectName: 'shop', changes: false, agents: { claude: { files: true, changes: false } } });
  });
});

describe('opening a folder for changes', () => {
  it('is not possible through any route', async () => {
    const t = await boot();
    t.repo.setProjectChanges(t.shop.id, false);
    const thread = t.thread({ changeFiles: false });
    const { id } = t.shop;
    const project = { id, changes: true };
    const bodies = { ...project, workspaceId: id, project, projects: [project], limit: all, web: true };
    const routes = [
      ['PUT', '/api/access/claude'],
      ['PUT', `/api/access/${id}`],
      ['PUT', '/api/access'],
      ['PATCH', `/api/threads/${thread.id}`],
      ['POST', '/api/threads'],
      ...['PUT', 'PATCH', 'POST'].flatMap((method) => [
        [method, '/api/projects'],
        [method, `/api/projects/${id}`],
        [method, `/api/access/projects/${id}`],
      ]),
    ] as const;
    for (const [method, route] of routes) await t.api(route, method, bodies);
    expect(t.repo.getProject(id)).toEqual({ ...t.shop, changes: false });
  });

  it('is only done by the command on the Mac', () => {
    const users = fs
      .readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => /setProjectChanges|UPDATE projects/.test(fs.readFileSync(path.join('src', file), 'utf8')));
    expect(users).toEqual([path.join('server', 'db', 'repo.ts')]);
  });
});

describe('a question that is asked again', () => {
  async function failed(t: Awaited<ReturnType<typeof boot>>, thread: ThreadRecord): Promise<RunRecord> {
    t.h.fail = ({ phase }) => phase === 'direct';
    const run = await t.finish((await t.start(thread.id, 'parallel', { selectedAgents: ['claude'] })).id);
    t.h.fail = () => false;
    return run;
  }
  const again = (t: Server, run: RunRecord) =>
    t.api<{ run: RunRecord } & ApiErrorEnvelope>(`/api/runs/${run.id}/again`, 'POST', {});

  it('may change files as before, whatever the conversation has switched on now', async () => {
    const t = await boot();
    const thread = t.thread();
    const first = await failed(t, thread);
    expect(access(first)).toMatchObject({ changes: true, agents: { claude: { files: true, changes: true } } });
    t.repo.updateThread(thread.id, { workspaceId: null });
    const { status, body } = await again(t, first);
    expect(status).toBe(202);
    expect(access(body.run)).toEqual(access(first));
    await t.finish(body.run.id);
  });

  it('may not when it did not before, or when the folder or the limit says no now', async () => {
    const t = await boot();
    const thread = t.thread({ changeFiles: false });
    const first = await failed(t, thread);
    t.repo.updateThread(thread.id, { changeFiles: true });
    const { body } = await again(t, first);
    expect(access(body.run)).toMatchObject({ changes: false, agents: { claude: { files: true, changes: false } } });
    await t.finish(body.run.id);

    const second = await failed(t, thread);
    expect(access(second).agents.claude!.changes).toBe(true);
    t.repo.setAccessLimit('claude', { ...all, changes: false });
    const lowered = (await again(t, second)).body.run;
    expect(access(lowered).agents.claude).toEqual({ web: false, files: true, changes: false });
    await t.finish(lowered.id);
    t.repo.setAccessLimit('claude', all);
    t.repo.setProjectChanges(t.shop.id, false);
    const closed = (await again(t, second)).body.run;
    expect(access(closed)).toMatchObject({ changes: false, agents: { claude: { changes: false } } });
    await t.finish(closed.id);
  });

  it('waits until changes to another folder are decided', async () => {
    const t = await boot();
    const thread = t.thread();
    const first = await failed(t, thread);
    t.repo.updateThread(thread.id, { workspaceId: t.blog.id });
    addWaiting(t, thread.id, t.blog);
    expect(await again(t, first)).toMatchObject({ status: 409, body: { error: { code: 'CHANGES_WAITING' } } });
    const [answer] = t.messages(first.id, 'reply');
    expect(await t.retry(answer!.id)).toMatchObject({ status: 409 });
    expect(t.repo.listRuns(thread.id)).toHaveLength(1);
    t.repo.db.run('DELETE FROM change_sets');
    expect((await t.retry(answer!.id)).message?.status).toBe('completed');
  });
});

describe('a message that waits', () => {
  const later = { id: 'wait-1', content: 'Now the footer', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], quality: 'fast', waitsFor: 'answer' };

  /** Leaves a message while an answer is written, does `change`, and lets the answer finish. */
  async function leave(t: Awaited<ReturnType<typeof boot>>, thread: ThreadRecord, change: () => void) {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    t.h.before = ({ prompt }) => (prompt.includes('FIRST') && !prompt.includes('footer') ? held : undefined);
    const run = await t.start(thread.id, 'parallel', { content: 'FIRST question', selectedAgents: ['claude'] });
    expect((await t.api(`/api/threads/${thread.id}/waiting`, 'POST', later)).status).toBe(202);
    change();
    finish();
    await t.finish(run.id);
    return t.waitFor(() => {
      const row = t.repo.db.get<{ problem: string | null }>('SELECT problem FROM waiting_messages');
      return row?.problem ?? t.repo.getRunByIdempotencyKey(thread.id, later.id);
    }, 'the message to be sent or refused');
  }

  it('is sent with the right to suggest changes that it was written with', async () => {
    const t = await boot(['claude', 'codex']);
    const run = (await leave(t, t.thread(), () => {})) as RunRecord;
    expect(access(run)).toMatchObject({ changes: true, agents: { claude: { files: true, changes: true } } });
    await t.finish(run.id);
  });

  it('gets no right that was given only afterwards', async () => {
    const t = await boot();
    const thread = t.thread({ changeFiles: false });
    const run = (await leave(t, thread, () => t.repo.updateThread(thread.id, { changeFiles: true }))) as RunRecord;
    expect(access(run)).toMatchObject({ changes: false, agents: { claude: { changes: false } } });
    await t.finish(run.id);
  });

  it.each([
    ['the switch is off', (t: Awaited<ReturnType<typeof boot>>, id: string) => t.repo.updateThread(id, { changeFiles: false }), /switched off/],
    ['the folder is closed', (t: Awaited<ReturnType<typeof boot>>) => t.repo.setProjectChanges(t.shop.id, false), /not open for changes/],
    ['the limit is lower', (t: Awaited<ReturnType<typeof boot>>) => t.repo.setAccessLimit('claude', { ...all, changes: false }), /Claude may do less/],
  ])('stays with the reason when %s now', async (_name, change, reason) => {
    const t = await boot();
    const thread = t.thread();
    expect(await leave(t, thread, () => change(t, thread.id))).toMatch(reason);
    const { body } = await t.api<{ waiting: WaitingMessage }>(`/api/threads/${thread.id}/waiting`);
    expect(body.waiting.text).toBe(later.content);
  });
});

describe('Auto in a conversation with changes on', () => {
  const route = async (t: Awaited<ReturnType<typeof boot>>, content: string, thread = t.thread()) => {
    const { run } = await t.server.engine.startRun({ threadId: thread.id, content, routing: 'auto' });
    await t.finish(run.id);
    return run.configSnapshot.routing as RouteDecision;
  };

  it('asks an agent that may change files, and elsewhere the usual one', async () => {
    const t = await boot(['antigravity']);
    const question = 'Fix the bug in the total of the cart';
    expect((await route(t, question)).agents).toEqual(['antigravity']);
    expect((await route(t, question, t.thread({ changeFiles: false }))).agents).toEqual(['claude']);
    expect((await route(t, `@grok ${question}`)).agents).toEqual(['grok']);
    expect((await route(t, `Ask Grok to fix the bug in the cart`)).agents).toEqual(['grok']);
    t.repo.setAccessLimit('antigravity', { ...all, changes: false });
    expect((await route(t, question)).agents).toEqual(['claude']);
  });

  it('puts them into the team', async () => {
    const t = await boot(['antigravity']);
    const team = await route(t, 'Please work together on the architecture of the cart and list the tradeoffs');
    expect(team.resolvedMode).toBe('collaborate');
    expect(team.agents).toHaveLength(3);
    expect(team.agents).toContain('antigravity');
  });

  it('keeps to them when a model chooses who answers, unless the message names another agent', async () => {
    const t = await boot(['antigravity', 'grok'], { ROUTER_LLM_ENABLED: 'true' });
    const chooses = (outcome: string, choice: Record<string, unknown>) => {
      t.h.script = ({ phase, prompt }) =>
        phase === 'service' && prompt.includes('router_prompt')
          ? JSON.stringify({ outcome, taskClass: 'chat', confidence: 0.9, reason: 'It fits', ...choice })
          : undefined;
    };
    const unsure = 'Обсудите все вместе, стоит ли нам переходить на микросервисы.';
    chooses('single', { provider: 'grok' });
    expect(await route(t, unsure)).toMatchObject({ source: 'llm', agents: ['grok'] });
    chooses('single', { provider: 'claude' });
    expect((await route(t, unsure)).agents).toEqual(['grok']);
    expect((await route(t, unsure, t.thread({ changeFiles: false }))).agents).toEqual(['claude']);
    expect((await route(t, `${unsure} Claude?`)).agents).toEqual(['claude']);
  });

  it('lets one of them take over for another, and nobody else, when an agent should do less', async () => {
    const t = await boot(['claude', 'antigravity']);
    const question = 'Fix the bug in the total of the cart';
    t.repo.setWorkShare('claude', 'less');
    expect((await route(t, question)).agents).toEqual(['antigravity']);
    t.repo.setAccessLimit('antigravity', { ...all, changes: false });
    expect((await route(t, question)).agents).toEqual(['claude']);
    expect((await route(t, question, t.thread({ changeFiles: false }))).agents).not.toEqual(['claude']);
  });

  it('does not stay with the last agent when that one may not change files', () => {
    const last = { selectedAgents: ['grok'], status: 'completed' } as RunRecord;
    const choose = (prefer: ProviderId[]) =>
      classifyHeuristic({
        prompt: 'And what about the footer?',
        healthy: ['antigravity', 'claude', 'grok'],
        healthById: new Map(),
        quality: 'fast',
        lastRun: last,
        prefer,
      }).decision.agents;
    expect(choose([])).toEqual(['grok']);
    expect(choose(['grok', 'claude'])).toEqual(['grok']);
    expect(choose(['claude'])).toEqual(['claude']);
    // None of them is ready, so it goes on as if there were no such wish.
    expect(choose(['codex'])).toEqual(['grok']);
  });

  it('gives the question to one that may change files when the first is at its limit', async () => {
    const t = await boot(['claude', 'codex']);
    const answer = t.server.adapters.getAdapter('claude');
    vi.spyOn(answer, 'streamTurn').mockImplementation(async function* () {
      yield { type: 'error', code: 'CLI_SUBSCRIPTION_CAP', message: 'Limit reached', retryable: false };
    });
    const { run } = await t.server.engine.startRun({
      threadId: t.thread().id,
      content: 'Fix the bug in the total of the cart',
      routing: 'auto',
    });
    const done = await t.finish(run.id);
    expect(done.selectedAgents).toEqual(['codex']);
    expect(access(done).agents.codex).toEqual({ web: false, files: false, changes: true, text: true });
  });
});
