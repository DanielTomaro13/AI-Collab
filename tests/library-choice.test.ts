import { afterEach, describe, expect, it } from 'vitest';
import { LIBRARY_LIMITS, type LibraryEntry } from '../src/shared/library.js';
import type { ProviderId, RunRecord } from '../src/shared/types.js';
import type { WaitingMessage } from '../src/shared/waiting.js';
import type { Library } from '../src/server/library/index.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

type Server = Awaited<ReturnType<typeof bootEngine>>;
type Failure = { error: { message: string; problem?: string } };

/** A library with these roles and skills. Its words can be changed on the way. */
async function boot(words: Record<string, string> = {}, skillsOf: Record<string, string[]> = {}) {
  const t = await bootEngine();
  const shelf: Record<string, string> = {
    'role/editor': 'BE_AN_EDITOR',
    'role/coach': 'BE_A_COACH',
    'skill/reply': 'WRITE_A_REPLY',
    'skill/table': 'MAKE_A_TABLE',
    'skill/list': 'MAKE_A_LIST',
    ...words,
  };
  const fake: Partial<Library> = {
    textOf: (kind, id) =>
      shelf[`${kind}/${id}`] ? { kind, id, name: id, short: `About ${id}.`, text: shelf[`${kind}/${id}`]! } : undefined,
    get: (kind, id) =>
      shelf[`${kind}/${id}`] ? ({ item: { kind, id, title: id, skills: skillsOf[id] } } as LibraryEntry) : undefined,
  };
  Object.assign(t.server.library, fake);
  return { t, shelf };
}

const patch = <T = { library?: unknown } & Partial<Failure>>(t: Server, id: string, body: unknown) =>
  t.api<T>(`/api/threads/${id}`, 'PATCH', body);
const chosenIn = async (t: Server, id: string) => (await t.api<{ library: unknown }>(`/api/threads/${id}`)).body.library;
const named = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const wordsIn = (system: string) => system.match(/BE_\w+|WRITE_\w+|MAKE_\w+/g) ?? [];

async function ask(t: Server, threadId: string, body: Record<string, unknown> = {}) {
  const input = { content: 'Question', mode: 'parallel', routing: 'manual', selectedAgents: ['claude'], ...body };
  const res = await t.api<{ run: RunRecord } & Partial<Failure>>(`/api/threads/${threadId}/runs`, 'POST', input);
  if (res.status !== 202) return { ...res, run: undefined };
  return { ...res, run: await t.finish(res.body.run.id) };
}

describe('a role and skills in a conversation', () => {
  it('stay on until they are taken off, on every device', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    expect(await chosenIn(t, id)).toEqual({ role: null, skills: [] });
    expect((await patch(t, id, { role: 'editor' })).body.library).toEqual({ role: named('editor')[0], skills: [] });
    await patch(t, id, { keepSkill: 'reply' });
    await patch(t, id, { keepSkill: 'reply' });
    expect(await chosenIn(t, id)).toEqual({ role: named('editor')[0], skills: named('reply') });

    await ask(t, id);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'WRITE_A_REPLY']);

    await patch(t, id, { role: null });
    await patch(t, id, { dropSkill: 'reply' });
    expect(await chosenIn(t, id)).toEqual({ role: null, skills: [] });
    expect(t.server.db.get('SELECT library_json FROM threads WHERE id = ?', id)).toEqual({ library_json: null });
    await ask(t, id);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual([]);
  });

  it('can be chosen with the first message already', async () => {
    const { t } = await boot();
    const res = await t.api<{ thread: { id: string }; library: unknown }>('/api/threads', 'POST', { role: 'coach', keepSkill: 'list' });
    expect(res.status).toBe(201);
    expect(res.body.library).toEqual({ role: named('coach')[0], skills: named('list') });
    expect(await chosenIn(t, res.body.thread.id)).toEqual(res.body.library);
    const two = await t.api<{ library: unknown }>('/api/threads', 'POST', { keepSkill: ['list', 'table'] });
    expect(two.body.library).toEqual({ role: null, skills: named('list', 'table') });
    expect((await t.api('/api/threads', 'POST', { keepSkill: ['list', 'table', 'reply'] })).status).toBe(400);
  });

  it('keep their words when the library changes them', async () => {
    const { t, shelf } = await boot();
    const { id } = t.thread();
    await patch(t, id, { role: 'editor' });
    shelf['role/editor'] = 'BE_SOMETHING_ELSE';
    await ask(t, id);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR']);
  });

  it('come and go together when a role brings skills along', async () => {
    const { t } = await boot({}, { editor: ['table', 'gone'] });
    const { id } = t.thread();
    await patch(t, id, { keepSkill: 'reply' });
    await patch(t, id, { role: 'editor' });
    expect(await chosenIn(t, id)).toEqual({ role: named('editor')[0], skills: named('reply', 'table') });
    await patch(t, id, { role: 'coach' });
    expect(await chosenIn(t, id)).toEqual({ role: named('coach')[0], skills: named('reply') });
  });

  it('are refused, and nothing changes, when they are gone, too many or too long together', async () => {
    const half = 'x'.repeat(LIBRARY_LIMITS.together / 2);
    const { t } = await boot({ 'role/long': half, 'skill/long': `${half}x`, 'skill/other': half });
    const { id } = t.thread();
    const refused = async (body: unknown) => {
      const before = await chosenIn(t, id);
      const res = await patch<Failure>(t, id, body);
      expect(await chosenIn(t, id)).toEqual(before);
      return [res.status, res.body.error.problem, res.body.error.message];
    };
    expect(await refused({ role: 'nobody' })).toEqual([404, 'gone', 'This is not in your library any more.']);
    await patch(t, id, { role: 'long', keepSkill: 'other' });
    expect(await chosenIn(t, id)).toEqual({ role: named('long')[0], skills: named('other') });
    expect(await refused({ keepSkill: 'reply' })).toEqual([
      422,
      'too_long_together',
      'long and these skills are too long together. Take one off.',
    ]);
    await patch(t, id, { role: null, keepSkill: 'reply' });
    expect(await refused({ keepSkill: 'list' })).toEqual([
      422,
      'too_many_skills',
      '2 skills can be on at once. Take one off first.',
    ]);
    expect((await patch(t, 'no-such-thread', { role: 'editor' })).status).toBe(404);
  });
});

describe('skills for one message', () => {
  it('count for that message only, after what stays on', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    await patch(t, id, { role: 'editor', keepSkill: 'reply' });
    const { run } = await ask(t, id, { skills: ['reply', 'table'] });
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'WRITE_A_REPLY', 'MAKE_A_TABLE']);
    await ask(t, id, { skills: ['table', 'table'] });
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'WRITE_A_REPLY', 'MAKE_A_TABLE']);
    expect(JSON.stringify(run!.configSnapshot.extras)).toContain('MAKE_A_TABLE');
    await ask(t, id);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'WRITE_A_REPLY']);
  });

  it('are refused before anything is asked', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    expect((await ask(t, id, { skills: ['nobody'] })).body.error).toMatchObject({ problem: 'gone' });
    expect((await ask(t, id, { skills: ['reply', 'table', 'list'] })).status).toBe(400);
    expect(t.server.repo.listRuns(id)).toEqual([]);
  });
});

describe('a message that waits', () => {
  const later = (more: Record<string, unknown> = {}) => ({
    id: 'wait-1',
    content: 'LATER',
    mode: 'parallel',
    routing: 'manual',
    selectedAgents: ['claude'],
    waitsFor: 'answer',
    ...more,
  });
  const leave = (t: Server, threadId: string, more?: Record<string, unknown>) =>
    t.api<{ waiting: WaitingMessage | null }>(`/api/threads/${threadId}/waiting`, 'POST', later(more));
  const sentCall = (t: Server) => t.calls.find(({ prompt }) => prompt.includes('LATER'));

  it('is sent with the words that were chosen when it was left', async () => {
    const { t, shelf } = await boot();
    const { id } = t.thread();
    await patch(t, id, { role: 'editor' });
    let go = () => {};
    t.h.before = ({ prompt }) => (prompt.includes('LATER') ? undefined : new Promise<void>((done) => (go = done)));
    const first = await t.start(id, 'parallel', { content: 'FIRST', selectedAgents: ['claude'] });
    expect((await leave(t, id, { skills: ['table'] })).status).toBe(202);
    await patch(t, id, { role: 'coach' });
    delete shelf['skill/table'];
    await t.waitFor(() => t.calls.length > 0, 'the first answer');
    go();
    await t.finish(first.id);
    const call = await t.waitFor(() => sentCall(t), 'the message that waited');
    expect(wordsIn(call.system)).toEqual(['BE_AN_EDITOR', 'MAKE_A_TABLE']);
  });

  it('goes back into the box with its skills, but without their words', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    t.h.before = () => new Promise(() => {});
    const first = await t.start(id, 'parallel', { content: 'FIRST', selectedAgents: ['claude'] });
    await leave(t, id, { skills: ['table'] });
    const back = await t.api<{ message: Record<string, unknown> }>(`/api/threads/${id}/waiting/wait-1`, 'DELETE');
    expect(back.body.message).toMatchObject({ content: 'LATER', skills: ['table'] });
    expect(back.body.message).not.toHaveProperty('texts');
    await t.server.engine.stopRun(first.id);
  });

  it('lets a workflow finish that is still at work between two of its answers', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    let isBusy = true;
    t.server.workflows.isBusy = (threadId) => threadId === id && isBusy;
    await leave(t, id);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(sentCall(t)).toBeUndefined();
    isBusy = false;
    await t.waitFor(() => sentCall(t), 'the message that waited');
  });

  it('also when that has begun while the agents were asked whether they are ready', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    const { adapters, workflows } = t.server;
    let isBusy = false;
    workflows.isBusy = () => isBusy;
    const getHealth = adapters.getHealth.bind(adapters);
    let isFirst = true;
    adapters.getHealth = (...args) => {
      if (isFirst) isBusy = true;
      isFirst = false;
      return getHealth(...args);
    };
    await leave(t, id);
    await t.waitFor(() => isBusy, 'the workflow');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sentCall(t)).toBeUndefined();
    isBusy = false;
    await t.waitFor(() => sentCall(t), 'the message that waited');
  });
});

describe('asking again', () => {
  const again = async (t: Server, run: RunRecord, agentId?: ProviderId) => {
    const res = await t.api<{ run: RunRecord }>(`/api/runs/${run.id}/again`, 'POST', agentId ? { agentId } : {});
    expect(res.status).toBe(202);
    return t.finish(res.body.run.id);
  };

  it('uses the words of then, also for another agent, and not what is chosen by now', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    await patch(t, id, { role: 'editor' });
    t.h.fail = () => true;
    const { run } = await ask(t, id, { skills: ['table'] });
    expect(run!.status).toBe('failed');
    t.h.fail = () => false;
    await patch(t, id, { role: 'coach' });

    const same = await again(t, run!);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'MAKE_A_TABLE']);
    expect(same.configSnapshot.extras).toEqual(run!.configSnapshot.extras);
    const other = await again(t, run!, 'grok');
    expect(other.selectedAgents).toEqual(['grok']);
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual(['BE_AN_EDITOR', 'MAKE_A_TABLE']);
  });

  it('adds nothing when nothing was chosen then', async () => {
    const { t } = await boot();
    const { id } = t.thread();
    const { run } = await ask(t, id);
    await patch(t, id, { role: 'coach' });
    const other = await again(t, run!, 'grok');
    expect(wordsIn(t.calls.at(-1)!.system)).toEqual([]);
    expect(other.configSnapshot).not.toHaveProperty('extras');
  });

  it('is a question of its own when it was a part of a workflow, under the same limits', async () => {
    const { t } = await boot();
    const thread = t.openThread();
    const step = (text: string, only: ProviderId) => ({ kind: 'step' as const, name: 'Step', short: '', text, only });
    const ceiling = { claude: { web: true, files: false, changes: false }, grok: { web: false, files: false, changes: false } };
    const first = await t.finish((await t.start(thread.id, 'parallel', { content: 'LEASE', selectedAgents: ['claude'] })).id);
    const part = await t.start(thread.id, 'parallel', {
      content: '',
      selectedAgents: ['claude', 'grok'],
      extras: {
        texts: [step('WRITE_FOR', 'claude'), step('WRITE_AGAINST', 'grok')],
        sameQuestionAs: first.id,
        reads: { conversation: false, results: [{ runId: first.id, title: 'First' }] },
        partOf: { workflow: 'w', part: 2, of: 2, title: 'For and against' },
        ceiling,
        neverPaid: true,
      },
    });
    await t.finish(part.id);
    const run = await again(t, t.server.repo.getRun(part.id)!, 'antigravity');
    const call = t.calls.at(-1)!;
    expect(call.agent).toBe('antigravity');
    expect(wordsIn(call.system)).toEqual(['WRITE_FOR']);
    expect(call.req.access).toBeUndefined();
    expect(call.prompt).toContain('LEASE');
    expect(call.prompt).toContain('<earlier_result title="First"');
    expect(run.triggerMsgId).not.toBe(first.triggerMsgId);
    const { ceiling: kept, neverPaid, partOf, sameQuestionAs } = run.configSnapshot.extras as Record<string, unknown>;
    expect({ kept, neverPaid, partOf, sameQuestionAs }).toEqual({ kept: ceiling, neverPaid: true, partOf: undefined, sameQuestionAs: undefined });
  });
});
