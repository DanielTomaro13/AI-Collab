import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryEntry, LibraryItem } from '../src/shared/library.js';
import { readExtras } from '../src/shared/run-extras.js';
import type { RunRecord } from '../src/shared/types.js';
import { startServer } from '../src/server/index.js';
import { createPairingOffer } from '../src/server/security/auth.js';
import { bootEngine, closeAll } from './engine-harness.js';

afterEach(closeAll);

type Listed = { entries: LibraryEntry[]; version: string };
type Failure = { error: { message: string; problem?: string } };

const own = (id: string, more: Partial<LibraryItem> = {}): LibraryItem => ({
  kind: 'role', id, title: 'Planner', card: 'Plans it.', description: '', ask: 'What is it about?', example: '', sample: '',
  needs: [], helps: [], prefer: [], text: 'PLAN_IT step by step.', ...more,
});

describe('the library on the devices of the owner', () => {
  it('shows what comes with the app, and says when nothing has changed', async () => {
    const t = await bootEngine();
    const { body } = await t.api<Listed>('/api/library');
    expect(body.entries.map(({ item }) => item.title)).toEqual(expect.arrayContaining(['Editor', 'Plan a change', 'Fresh ideas', 'Morning briefing']));
    expect(body.entries.every(({ from, changed, note }) => from === 'app' && !changed && !note)).toBe(true);
    const ask = (version: string) => fetch(`${t.server.baseUrl}/api/library`, { headers: { 'If-None-Match': version } });
    expect((await ask(body.version)).status).toBe(304);
    await t.api('/api/library/role/editor', 'PUT', { note: 'British spelling.' });
    const changed = await ask(body.version);
    expect(changed.status).toBe(200);
    expect(((await changed.json()) as Listed).version).not.toBe(body.version);
  });

  it('takes a role that the owner made, uses it in an answer, and lets it go again', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    const saved = await t.api<{ entry: LibraryEntry }>('/api/library/role/own-1', 'PUT', { item: own('own-1'), note: 'Weeks begin on Monday.' });
    expect(saved).toMatchObject({ status: 200, body: { entry: { from: 'own', item: { title: 'Planner' }, note: 'Weeks begin on Monday.' } } });
    const chosen = await t.api<{ library: unknown }>(`/api/threads/${id}`, 'PATCH', { role: 'own-1' });
    expect(chosen.body.library).toEqual({ role: { id: 'own-1', name: 'Planner' }, skills: [] });
    const run = await t.start(id, 'parallel', { selectedAgents: ['claude'] });
    await t.finish(run.id);
    expect(t.calls.at(-1)!.system).toContain('PLAN_IT step by step.');
    expect(t.calls.at(-1)!.system).toContain('Weeks begin on Monday.');
    expect((await t.api<Listed>('/api/library')).body.entries[0]).toMatchObject({ item: { id: 'own-1' }, lastUsedAt: expect.any(Number) });

    expect(await t.api('/api/library/role/own-1', 'DELETE')).toMatchObject({ status: 200, body: { entry: null, removed: { note: 'Weeks begin on Monday.' } } });
    expect(await t.api('/api/library/role/own-1', 'DELETE')).toMatchObject({ status: 200, body: { entry: null, removed: null } });
    // The conversation keeps its copy.
    await t.finish((await t.start(id, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(t.calls.at(-1)!.system).toContain('PLAN_IT step by step.');
  });

  it('tells the devices the names of what a run was given, and keeps the words with the run', async () => {
    const t = await bootEngine();
    const { id } = t.thread();
    await t.api('/api/library/role/own-1', 'PUT', { item: own('own-1') });
    await t.api(`/api/threads/${id}`, 'PATCH', { role: 'own-1' });
    const sent = await t.api<{ run: RunRecord }>(`/api/threads/${id}/runs`, 'POST', { content: 'Hello', selectedAgents: ['claude'] });
    const run = await t.finish(sent.body.run.id);
    const events = t.server.repo.listEventsForRun(run.id).filter(({ payload }) => payload.run);
    expect(events.map(({ type }) => type)).toEqual(['run.routed', 'run.started', 'run.completed']);
    const { runs } = (await t.api<{ runs: RunRecord[] }>(`/api/threads/${id}`)).body;
    for (const told of [sent.body.run, runs[0]!, ...events.map(({ payload }) => payload.run as RunRecord)]) {
      expect(readExtras(told)?.texts).toMatchObject([{ kind: 'role', id: 'own-1', name: 'Planner' }]);
      expect(JSON.stringify(told)).not.toContain('PLAN_IT');
    }
    expect(readExtras(run)?.texts).toMatchObject([{ text: 'PLAN_IT step by step.' }]);
  });

  it('puts one of ours back to the original', async () => {
    const t = await bootEngine();
    const editor = (await t.api<Listed>('/api/library')).body.entries.find(({ item }) => item.id === 'editor')!;
    const mine = { ...editor.item, text: 'MY_WORDS' };
    const changed = await t.api<{ entry: LibraryEntry }>('/api/library/role/editor', 'PUT', { item: mine });
    expect(changed.body.entry).toMatchObject({ changed: true, item: { text: 'MY_WORDS' }, original: editor.item });
    const back = await t.api<{ entry: LibraryEntry; removed: LibraryEntry }>('/api/library/role/editor', 'DELETE');
    expect(back.body.entry).toEqual({ ...editor, lastUsedAt: null });
    // For Undo: what stood there, whichever device wrote it last.
    expect(back.body.removed).toEqual(changed.body.entry);
  });

  it('refuses in plain words what cannot be stored', async () => {
    const t = await bootEngine();
    const put = async (place: string, body: unknown) => {
      const res = await t.api<Failure>(`/api/library/${place}`, 'PUT', body);
      return [res.status, res.body.error?.problem, res.body.error?.message];
    };
    const unreadable = 'This could not be read. Check it and save it again.';
    expect(await put('role/own', { item: own('own', { text: ' ' }) })).toEqual([400, undefined, 'Say in a line or two what it should do.']);
    expect(await put('role/own', { item: own('own', { title: '' }) })).toEqual([400, undefined, unreadable]);
    expect(await put('role/own', { item: { ...own('own'), needs: ['everything'] } })).toEqual([400, undefined, unreadable]);
    expect(await put('team/own', { item: own('own') })).toEqual([400, undefined, unreadable]);
    const steps = [{ title: 'Look', agents: 1, who: 'any', reads: 'conversation', text: 'Look at it.' }];
    expect(await put('role/own', { item: { ...own('own', { kind: 'workflow', text: '' }), steps } })).toEqual([400, undefined, unreadable]);
    expect(await put('role/own', null)).toEqual([400, undefined, unreadable]);
    expect(await put('role/own', { note: 'x' })).toEqual([404, 'gone', 'This is not in your library any more.']);
    expect((await put('role/own', { item: own('own', { text: 'x'.repeat(4_001) }) }))[1]).toBe('too_long');
    expect((await put('role/own', { item: own('own', { title: 'editor' }) }))[1]).toBe('title_taken');
    expect((await put('role/editor', { note: 'x', basedOn: 5 }))[1]).toBe('changed_elsewhere');
    expect((await t.api<Listed>('/api/library')).body.entries.some(({ from }) => from === 'own')).toBe(false);
  });

  it('keeps names that can be read, without marks that nobody sees', async () => {
    const t = await bootEngine();
    const save = (id: string, title: string) =>
      t.api<{ entry?: LibraryEntry }>(`/api/library/role/${id}`, 'PUT', { item: own(id, { title }) });
    expect((await save('turned', '\u202eBaker\u0007\ud800 \u{1f468}\u200d\u{1f373}')).body.entry!.item.title).toBe('Baker \u{1f468}\u200d\u{1f373}');
    expect((await save('nothing', '\u200b \u2060')).status).toBe(400);
  });

  it('does not take where a skill comes from out of the words of a device', async () => {
    const t = await bootEngine();
    const item = own('own', { kind: 'skill', id: 'other', title: 'Table' });
    const source = { link: 'https://example.com', leftOut: [] };
    const { body } = await t.api<{ entry: LibraryEntry }>('/api/library/skill/own', 'PUT', { item, source, from: 'app' });
    expect(body.entry).toMatchObject({ from: 'own', item: { kind: 'skill', id: 'own' } });
    expect(body.entry.source).toBeUndefined();
  });
});

describe('without a signed-in device', () => {
  it('nothing of the library can be read or changed', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-library-')));
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1', PORT: '0', AI_COLLAB_DATA_DIR: path.join(root, 'app/data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock', LOG_LEVEL: 'error', CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true, skipCaffeinate: true, skipStartupQr: true, skipSignalHandlers: true,
    });
    try {
      const send = (method: string, path: string, headers: Record<string, string> = {}, body?: object) =>
        fetch(`${server.baseUrl}${path}`, {
          method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
        });
      const statuses = async (headers?: Record<string, string>) => [
        (await send('GET', '/api/library', headers)).status,
        (await send('PUT', '/api/library/role/editor', headers, { note: 'x' })).status,
        (await send('DELETE', '/api/library/role/editor', headers)).status,
      ];
      expect(await statuses()).toEqual([401, 401, 401]);
      expect(await statuses({ Authorization: `Bearer ${'a'.repeat(64)}` })).toEqual([401, 401, 401]);

      const { pin } = createPairingOffer(server.repo, server.config);
      const paired = await send('POST', '/api/auth/pair', {}, { pin });
      const device = { Cookie: paired.headers.get('set-cookie')!.split(';')[0]! };
      const made = await send('POST', '/api/tokens', device, { label: 'Shortcuts', scopes: ['shortcuts:ask'] });
      const { token } = (await made.json()) as { token: string };
      expect(await statuses({ Authorization: `Bearer ${token}` })).toEqual([401, 401, 401]);
      expect(server.library.get('role', 'editor')?.note).toBe('');

      expect(await statuses(device)).toEqual([200, 200, 200]);
      expect((await send('POST', '/api/auth/logout', device)).status).toBe(200);
      expect(await statuses(device)).toEqual([401, 401, 401]);
    } finally {
      await server.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
