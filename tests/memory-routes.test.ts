import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/server/memory/store.js';
import { sha256Hex } from '../src/server/security/auth.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';
import { EMPTY_MEMORY, type MemoryLine, type MemoryView, type SavedLine, type SuggestionAnswer } from '../src/shared/memory.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { STUDY } from './linked-harness.js';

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

describe('the answers that are filled in later', () => {
  it('are asked for in the right way already', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    expect((await t.api(`/api/memory/goes-along?agent=grok&threadId=${id}`)).body).toEqual({ parts: [], leftOut: 0 });
    expect((await t.api('/api/memory/goes-along?agent=grok&threadId=gone')).status).toBe(404);
    expect((await t.api('/api/memory/goes-along')).status).toBe(400);
    expect((await t.api('/api/workload/jobs?agent=grok&limit=20')).body).toEqual({ jobs: [] });
    expect((await t.api('/api/workload/jobs?agent=grok&limit=21')).status).toBe(400);
  });
});
