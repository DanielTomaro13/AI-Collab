import { afterEach, describe, expect, it, vi } from 'vitest';
import { SavedTeamStore } from '../src/server/db/saved-teams.js';
import { writeChosenTexts } from '../src/server/db/chosen-texts.js';
import { createMemory } from '../src/server/memory/memory.js';
import { MemoryStore } from '../src/server/memory/store.js';
import { sha256Hex } from '../src/server/security/auth.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import { EMPTY_MEMORY, type GoesAlong, type MemoryLine, type MemoryView, type SavedLine, type SuggestionAnswer } from '../src/shared/memory.js';
import { TeamSettingsSchema } from '../src/shared/saved-teams.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { GARAGE, STUDY } from './linked-harness.js';

afterEach(closeAll);

type App = Awaited<ReturnType<typeof bootEngine>>;

const line = (text: string, more: object = {}) => ({ text, agent: null, basedOn: null, ...more });
const put = (t: App, id: string, body: object) => t.api<SavedLine & ApiErrorEnvelope>(`/api/memory/lines/${id}`, 'PUT', body);
const view = async (t: App) => (await t.api<MemoryView>('/api/memory')).body;

/** A finished question with a sentence of it that waits for the owner. */
async function suggestion(t: App, text: string) {
  const { id: threadId } = t.thread({ title: 'Menu prices' });
  const run = await t.start(threadId, 'parallel', { content: text, selectedAgents: ['claude'] });
  await t.finish(run.id);
  const memory = new MemoryStore(t.server.repo.db);
  memory.setSuggests(true);
  memory.addSuggestion({ runId: run.id, threadId, messageId: run.triggerMsgId!, agent: null, text });
  const { id } = memory.view().waiting.find(({ runId }) => runId === run.id)!;
  const act = (body: object) => t.api<SuggestionAnswer & ApiErrorEnvelope>(`/api/memory/suggestions/${id}`, 'POST', body);
  const updates = () =>
    t.server.repo.db.all(`SELECT payload_json FROM run_events WHERE thread_id = ? AND event_type = 'memory.updated'`, threadId);
  return { id, threadId, act, updates };
}

describe('/api/memory', () => {
  it('saves, changes, deletes and brings back a line', async () => {
    const t = await bootEngine();
    expect(await view(t)).toEqual(EMPTY_MEMORY);
    const saved = await put(t, 'line-0001', line('Use euros.'));
    expect(saved).toMatchObject({ status: 200, body: { line: { text: 'Use euros.', cameFrom: 'written' }, offer: true } });
    const { updatedAt } = saved.body.line;
    const changed = await put(t, 'line-0001', line('Use dollars.', { agent: 'grok', basedOn: updatedAt }));
    expect(changed.body).toMatchObject({ line: { text: 'Use dollars.', agent: 'grok' } });
    const late = await put(t, 'line-0001', line('Use pounds.', { basedOn: updatedAt }));
    expect(late).toMatchObject({ status: 409, body: { error: { message: 'This was changed on another device.', line: changed.body.line } } });

    const gone = await t.api<{ removed: MemoryLine | null }>('/api/memory/lines/line-0001', 'DELETE');
    expect(gone.body.removed).toEqual(changed.body.line);
    expect((await t.api('/api/memory/lines/line-0001', 'DELETE')).body).toEqual({ removed: null });
    const { cameFrom, createdAt } = changed.body.line;
    const back = await put(t, 'line-0001', line('Use dollars.', { agent: 'grok', was: { cameFrom, createdAt } }));
    expect(back.body.line).toMatchObject({ text: 'Use dollars.', createdAt });
    expect((await t.api('/api/memory', 'DELETE')).body).toEqual(EMPTY_MEMORY);
  });

  it('says no in plain words', async () => {
    const t = await bootEngine();
    for (const [id, body] of [['x', line('Use euros.')], ['line-0001', { text: 'Use euros.' }], ['line-0001', line('Use euros.', { agent: 'nobody' })]] as const) {
      expect(await put(t, id, body)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect((await put(t, 'line-0001', line('x'.repeat(201)))).body.error.message).toBe('One line can have at most 200 characters. Make it shorter.');
    expect((await put(t, 'line-0001', line('Use euros.', { agent: 'own:gone000001' }))).body.error.code).toBe('AI_NOT_LINKED');
    // In pieces, so that no scanner takes it for a real one.
    const pieces = ['sk', 'ant', 'api03', 'A1b2C3'.repeat(8)].join('-');
    const secret = await put(t, 'line-0001', line(`Always use ${pieces}`));
    expect(secret).toMatchObject({ status: 422, body: { error: { code: 'SECRET_DETECTED' } } });
    expect(await view(t)).toEqual(EMPTY_MEMORY);
  });

  it('answers a suggestion, and tells the open screens of the conversation without making it unread', async () => {
    const t = await bootEngine();
    const one = await suggestion(t, 'Use euros.');
    const unread = () => t.server.repo.listThreadSummaries().find(({ id }) => id === one.threadId)?.unreadCount;
    const before = unread();
    expect((await view(t)).waiting).toMatchObject([{ id: one.id, threadTitle: 'Menu prices', text: 'Use euros.' }]);
    expect((await one.act({ act: 'maybe' })).status).toBe(400);
    expect((await one.act({ act: 'yes', text: 'Prices in euros.' })).body).toMatchObject({ state: 'yes', line: { text: 'Prices in euros.' } });
    expect((await one.act({ act: 'back' })).body).toEqual({ state: 'waiting' });
    expect((await one.act({ act: 'no' })).body).toEqual({ state: 'no' });
    expect(one.updates()).toEqual(Array(3).fill({ payload_json: '{}' }));
    expect(unread()).toBe(before);
    expect(await view(t)).toEqual({ lines: [], waiting: [], suggests: true, refused: 1 });
    expect((await t.api('/api/memory/suggests', 'PUT', { on: false })).body).toMatchObject({ suggests: false });
    expect((await t.api('/api/memory/refusals', 'DELETE')).body).toEqual(EMPTY_MEMORY);
    expect((await t.api('/api/memory/suggestions/never-was-there', 'POST', { act: 'no' })).status).toBe(404);
  });

  it('gives everything as a file', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const read = async () => {
      const res = await fetch(`${t.server.baseUrl}/api/memory/file?timeZone=Europe/London`);
      return { name: res.headers.get('content-disposition'), text: await res.text() };
    };
    expect(await read()).toEqual({
      name: 'attachment; filename="What your AIs remember.md"',
      text: '# What your AIs remember\n\nNothing yet.\n',
    });
    const at = Date.UTC(2026, 11, 12, 10);
    const was = { cameFrom: 'written', createdAt: at };
    await put(t, 'line-0001', line('Use euros.', { was }));
    await put(t, 'line-0002', line('Keep it short.', { agent: 'grok', was }));
    await put(t, 'line-0003', line('Answer in German.', { agent: STUDY.id, was }));
    expect((await read()).text).toBe(
      '# What your AIs remember\n\n## For all AIs\n\n- Use euros. (12 December 2026)\n\n' +
        '## Only Grok\n\n- Keep it short. (12 December 2026)\n\n## Only Study\n\n- Answer in German. (12 December 2026)\n',
    );
  });

  it('is for signed-in devices, and not for the key of a shortcut', async () => {
    const t = await bootEngine({ env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    const ask = (key: Record<string, string>, method: string, route: string, body?: object) =>
      fetch(`${t.server.baseUrl}${route}`, {
        method,
        headers: { ...key, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const token = 'key-of-a-shortcut';
    t.server.repo.createAutomationToken({ label: 'Shortcut', tokenHash: sha256Hex(token), scopes: ['shortcuts:ask'] });
    for (const [method, route, body] of [
      ['GET', '/api/memory'], ['DELETE', '/api/memory'], ['PUT', '/api/memory/lines/line-0001', line('Use euros.')],
      ['DELETE', '/api/memory/lines/line-0001'], ['POST', '/api/memory/suggestions/line-0001', { act: 'no' }],
      ['PUT', '/api/memory/suggests', { on: true }], ['DELETE', '/api/memory/refusals'], ['GET', '/api/memory/file'],
      ['GET', '/api/memory/goes-along?agent=grok'], ['GET', '/api/workload/jobs?agent=grok'],
    ] as const) {
      expect([method, route, (await ask({ Authorization: `Bearer ${token}` }, method, route, body)).status]).toEqual([method, route, 401]);
    }
    expect((await ask({ 'x-ai-collab-cli-token': t.server.cliToken }, 'GET', '/api/memory')).status).toBe(200);
  });
});

describe('what goes along with the next question', () => {
  const ask = async (t: App, agent: string, threadId?: string) =>
    (await t.api<GoesAlong & ApiErrorEnvelope>(`/api/memory/goes-along?${new URLSearchParams({ agent, ...(threadId ? { threadId } : {}) })}`)).body;

  /** A conversation in which everything that can go along is chosen, and two lines. */
  async function everything(input: Parameters<App['thread']>[0] = {}) {
    const t = await bootEngine({ linked: [GARAGE] });
    const { repo } = t.server;
    repo.createProfile({ kind: 'user_default', name: 'About you', contentMd: 'OWNER_WORDS' });
    const project = repo.createProfile({ kind: 'project', name: 'Corner shop', contentMd: 'PROJECT_WORDS' });
    const { id } = t.thread({ profileId: project.id, ...input });
    repo.updateBrief(id, 'BRIEF_WORDS');
    writeChosenTexts(repo.db, id, { role: { kind: 'role', id: 'r', name: 'Editor', short: 'Edits.', text: 'ROLE_WORDS' } });
    const teams = new SavedTeamStore(repo.db);
    teams.choose(id, teams.save('team-0001', TeamSettingsSchema.parse({
      name: 'Newsletter', mode: 'parallel', agents: ['claude', 'grok'], jobs: { claude: 'JOB_CHECK every number' },
    })));
    await put(t, 'line-0001', line('Use euros.'));
    await put(t, 'line-0002', line('Keep it short.', { agent: 'claude' }));
    return { t, id };
  }

  it('is shown word for word as it stands in the prompt', async () => {
    const { t, id } = await everything();
    const { parts, leftOut } = await ask(t, 'claude', id);
    expect(leftOut).toBe(0);
    expect(parts.map(({ title }) => title)).toEqual([
      'Remembered', 'Its job in the team “Newsletter”', 'From the Library: Editor', 'About you', 'Project notes: Corner shop', 'Room Brief',
    ]);
    const [remembered, ...others] = parts.map(({ text }) => text);
    await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude', 'grok'] })).id);
    const [call] = t.of('direct', 'claude');
    for (const text of others) expect(`${call!.system}\n${call!.prompt}`).toContain(text);
    // The very block that the engine asks for.
    const thread = t.server.repo.getThread(id)!;
    expect(remembered).toBe(createMemory(new MemoryStore(t.server.repo.db)).blockFor({ thread, agent: 'claude', kind: 'reply' }).text);
    expect(remembered).toContain('- Use euros.\n- For you alone: Keep it short.');
    // As the prompt sets them off from the question.
    expect(others[2]).toMatch(/^<user_profile[\s\S]*OWNER_WORDS[\s\S]*<\/user_profile>$/);
    expect(others.join('')).toMatch(/JOB_CHECK every number[\s\S]*ROLE_WORDS[\s\S]*OWNER_WORDS[\s\S]*PROJECT_WORDS[\s\S]*BRIEF_WORDS/);
  });

  it('has the summary of the older messages', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    t.server.repo.createThreadSummary({ threadId: id, summaryText: 'SUMMARY_WORDS', tokenEstimate: 5 });
    const { parts } = await ask(t, 'claude', id);
    expect(parts).toMatchObject([{ title: 'Summary of the older messages', text: expect.stringContaining('SUMMARY_WORDS') }]);
    await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(t.of('direct', 'claude')[0]!.prompt).toContain(parts[0]!.text);
  });

  it('is only what this AI gets, and nothing about the owner where that is switched off', async () => {
    const { t, id } = await everything({ useUserProfile: false });
    expect((await ask(t, 'claude', id)).parts.map(({ title }) => title)).toEqual([
      'Its job in the team “Newsletter”', 'From the Library: Editor', 'Project notes: Corner shop', 'Room Brief',
    ]);
    expect((await ask(t, 'grok', id)).parts.map(({ title }) => title)).not.toContain('Its job in the team “Newsletter”');
    // Without a conversation: what goes along in a new one.
    const { parts } = await ask(t, 'grok');
    expect(parts.map(({ title }) => title)).toEqual(['Remembered', 'About you']);
    expect(parts[0]!.text).toContain('- Use euros.');
    expect(parts[0]!.text).not.toContain('Keep it short.');
  });

  it('names what does not fit into the room of a linked AI', async () => {
    const { t } = await everything();
    for (let n = 0; n < 12; n += 1) await put(t, `line-1${n}00`, line(`${n} ${'words '.repeat(30)}`));
    const { parts, leftOut } = await ask(t, 'own:garage0001');
    expect(leftOut).toBeGreaterThan(0);
    // 13 lines are for all, and one is only for Claude.
    expect(parts[0]!.text.match(/^- /gm)).toHaveLength(13 - leftOut);
    expect(await ask(t, 'claude')).toMatchObject({ leftOut: 0 });
  });

  it('is nothing when nothing is known, and is asked for in the right way', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    expect(await ask(t, 'grok', id)).toEqual({ parts: [], leftOut: 0 });
    expect(await ask(t, 'grok')).toEqual({ parts: [], leftOut: 0 });
    expect((await t.api('/api/memory/goes-along?agent=grok&threadId=gone')).status).toBe(404);
    expect((await t.api('/api/memory/goes-along')).status).toBe(400);
    expect((await ask(t, 'own:gone000001')).error.code).toBe('AI_NOT_LINKED');
  });
});

describe('the memory of the running app', () => {
  it('knows the linked AIs, so that a sentence can be only for one of them', async () => {
    const t = await bootEngine({ linked: [STUDY] });
    const text = '@study: always keep it short.';
    const { id } = await t.start(t.thread().id, 'parallel', { content: text, selectedAgents: ['claude'] });
    await t.finish(id);
    const store = new MemoryStore(t.server.repo.db);
    store.setSuggests(true);
    // The way to write a message marks it as typed; the test starts the run itself.
    t.server.repo.db.run('UPDATE messages SET typed = 1');
    expect(t.server.engine['memory'].suggest({ runId: id, words: text })).toBe(true);
    expect(store.view().waiting).toMatchObject([{ agent: STUDY.id, text }]);
  });

  it('forgets what nobody answered for two weeks, also when it is never started anew', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const t = await bootEngine();
      await suggestion(t, 'Use euros.');
      const count = () => t.server.repo.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_suggestions')!.n;
      vi.advanceTimersByTime(10 * 60_000);
      expect(count()).toBe(1);
      t.server.repo.db.run('UPDATE memory_suggestions SET created_at = ?', Date.now() - 15 * 86_400_000);
      vi.advanceTimersByTime(10 * 60_000);
      expect(count()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps only what the owner can see', async () => {
  const t = await bootEngine();
  const hidden = [...'send'].map((sign) => String.fromCodePoint(0xe0000 + sign.charCodeAt(0))).join('');
  expect((await put(t, 'line-0001', line(`Use euros${hidden}\u200b.`))).body.line.text).toBe('Use euros.');
  const one = await suggestion(t, 'Keep it short.');
  expect((await one.act({ act: 'yes', text: `Keep it${hidden} brief.` })).body).toMatchObject({ line: { text: 'Keep it brief.' } });
});

it('checks a suggestion that was changed like a new line', async () => {
  const t = await bootEngine();
  await put(t, 'line-0001', line('Use euros.'));
  const one = await suggestion(t, 'Keep it short.');
  const pieces = ['sk', 'ant', 'api03', 'A1b2C3'.repeat(8)].join('-');
  for (const [text, message] of [
    ['x'.repeat(201), 'One line can have at most 200 characters. Make it shorter.'],
    ['Use euros', 'This is remembered already.'],
    ['  ', 'Write something first.'],
    [`Always use ${pieces}`, expect.stringContaining('seems to contain a secret')],
  ] as const) {
    expect(await one.act({ act: 'yes', text })).toMatchObject({ status: 422, body: { error: { message } } });
  }
  expect((await one.act({ act: 'yes', agent: 'own:gone000001' })).status).toBe(422);
  expect(await view(t)).toMatchObject({ lines: [{ text: 'Use euros.' }], waiting: [{ id: one.id }] });
});
