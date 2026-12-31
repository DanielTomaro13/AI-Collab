import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { madeDirOf } from '../src/server/machines/keeper.js';
import type { MachineDetail, MachinesOverview } from '../src/shared/machines.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { bootMachines, run, type MachineEngine } from './machines-engine.js';

/** What a phone can do with workspaces: look, stop, take away, delete. Never more. */

afterEach(closeAll);

type Answer<T> = { status: number; body: T & { error?: { message: string; problem?: string } } };
const at = <T = MachinesOverview>(t: MachineEngine, route: string, method = 'GET', body?: unknown) => t.api(route, method, body) as Promise<Answer<T>>;
const raw = (t: Pick<MachineEngine, 'server'>, route: string, init: RequestInit = {}) => fetch(`${t.server.baseUrl}${route}`, init);

async function used(t: MachineEngine, content = run('mkdir -p results; echo hello > results/a.txt; echo ok')) {
  const thread = await t.withMachine();
  const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content });
  await t.finish(asked.id);
  return { thread, asked, id: t.store.ofThread(thread)!.id };
}

describe('the list', () => {
  it('says how it stands with every workspace, and nothing that only the server needs', async () => {
    const t = await bootMachines();
    expect((await at(t, '/api/machines')).body).toMatchObject({ setup: { place: 'pretend', isOn: true, agents: expect.arrayContaining(['codex', 'antigravity', 'claude', 'grok']) }, machines: [], waits: [], bytes: 0 });
    const { thread, id } = await used(t);
    const { body } = await at(t, '/api/machines');
    expect(body.machines).toMatchObject([{ id, threadId: thread, title: 'Price list', state: 'awake', offersDelete: false }]);
    expect(JSON.stringify(body)).not.toContain(t.home);
    expect(Object.keys(body.setup!)).not.toContain('tag');
  });

  it('is empty where nothing was set up, and nothing can be switched on there', async () => {
    const t = await bootEngine();
    expect((await t.api('/api/machines')).body).toEqual({ setup: null, machines: [], waits: [], bytes: 0 });
    const { id } = t.thread();
    expect(await t.api(`/api/threads/${id}/machine`, 'PUT', {})).toMatchObject({ status: 409, body: { error: { problem: 'machine_needs_mac' } } });
    expect(await t.api('/api/threads', 'POST', { machine: {} })).toMatchObject({ status: 409, body: { error: { problem: 'machine_needs_mac' } } });
    expect(await t.api('/api/machines', 'PATCH', { isOn: false })).toMatchObject({ status: 409 });
    expect((await t.api<object>(`/api/threads/${id}`)).body).not.toHaveProperty('machine');
  });

  it('is for nobody who is not signed in', async () => {
    const t = await bootEngine({ env: { AI_COLLAB_DEV_NO_AUTH: 'false', AI_COLLAB_PRETEND_WORKSPACES: 'true' } });
    const { id } = t.thread();
    const json = { 'Content-Type': 'application/json' };
    for (const [method, route] of [
      ['GET', '/api/machines'], ['PATCH', '/api/machines'], ['POST', '/api/machines/check'], ['POST', '/api/machines/stop'], ['GET', '/api/machines/m'],
      ['POST', '/api/machines/m/stop'], ['POST', '/api/machines/m/fresh'], ['POST', '/api/machines/m/wake'], ['DELETE', '/api/machines/m'],
      ['GET', '/api/machines/m/files'], ['GET', '/api/machines/m/file'], ['PUT', `/api/threads/${id}/machine`], ['DELETE', `/api/threads/${id}/machine`],
      ['POST', `/api/threads/${id}/machine/files`], ['DELETE', `/api/threads/${id}/machine/files/g`], ['POST', '/api/runs/r/without-machine'],
      ['GET', '/api/messages/m/steps'], ['GET', '/api/made/f'],
    ] as const) {
      const res = await raw(t, route, { method, headers: method === 'GET' ? {} : json, ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }) });
      expect([route, res.status]).toEqual([route, 401]);
    }
  });
});

describe('the switches', () => {
  it('only take away. Whatever gives more needs the Mac', async () => {
    const t = await bootMachines();
    for (const body of [{ isOn: true }, { agents: ['claude'] }, { size: { diskGb: 100 } }, { withoutAgents: ['own:abc'] }, null]) {
      expect(await at(t, '/api/machines', 'PATCH', body)).toMatchObject({ status: 403, body: { error: { problem: 'machine_needs_mac' } } });
    }
    expect((await at(t, '/api/machines', 'PATCH', { withoutAgents: ['grok'] })).body.setup).toMatchObject({ isOn: true, agents: ['antigravity', 'claude', 'codex'] });
    expect((await at(t, '/api/machines', 'PATCH', { isOn: false })).body.setup).toMatchObject({ isOn: false });
    const { id } = t.thread();
    expect(await at(t, `/api/threads/${id}/machine`, 'PUT', {})).toMatchObject({ status: 409, body: { error: { problem: 'machine_needs_mac' } } });
  });

  it('go on in one conversation with one tap, and in a new one from the first message', async () => {
    const t = await bootMachines();
    const { id } = t.thread();
    expect((await at<{ thread: object }>(t, `/api/threads/${id}/machine`, 'PUT', {})).body.thread).toMatchObject({ machine: { isOn: true, knowsYou: false } });
    expect((await at<{ thread: object }>(t, `/api/threads/${id}/machine`, 'PUT', { knowsYou: true })).body.thread).toMatchObject({ machine: { isOn: true, knowsYou: true } });
    expect((await at<{ thread: object }>(t, `/api/threads/${id}/machine`, 'DELETE')).body.thread).toMatchObject({ machine: { isOn: false, knowsYou: true } });
    expect(await at(t, `/api/threads/${id}/machine`, 'PUT', { isOn: true })).toMatchObject({ status: 403 });
    expect(await at(t, '/api/threads/none/machine', 'PUT', {})).toMatchObject({ status: 404 });
    const { body } = await at<{ thread: { id: string } }>(t, '/api/threads', 'POST', { machine: {} });
    expect(body.thread).toMatchObject({ machine: { isOn: true, knowsYou: false } });
    expect(t.server.repo.getThread(body.thread.id)!.machine).toEqual({ isOn: true, knowsYou: false });
  });

  it('never leave a workspace together with a folder or a connection', async () => {
    const t = await bootMachines();
    const project = t.server.repo.createProject({ name: 'shop', path: t.projectDir });
    const { thread } = await used(t);
    const refused = { status: 409, body: { error: { problem: 'machine_not_together', message: 'Not together with the workspace.' } } };
    expect(await at(t, `/api/threads/${thread}`, 'PATCH', { workspaceId: project.id })).toMatchObject(refused);
    await t.server.machines.switchOff(thread);
    expect(await at(t, `/api/threads/${thread}`, 'PATCH', { workspaceId: project.id })).toMatchObject(refused);
    expect(await at(t, `/api/threads/${thread}`, 'PATCH', { workspaceId: null, title: 'Still fine' })).toMatchObject({ status: 200 });
    expect(await at(t, '/api/threads', 'POST', { machine: {}, workspaceId: project.id })).toMatchObject(refused);

    const other = t.server.repo.createThread({ title: 'With a folder', workspaceId: project.id }).id;
    await t.finish((await t.start(other, 'parallel', { selectedAgents: ['claude'] })).id);
    expect(await at(t, `/api/threads/${other}/machine`, 'PUT', {})).toMatchObject({
      status: 409, body: { error: { problem: 'machine_not_together', message: 'This conversation has used shop, and that could leave from there.' } },
    });
    // Also when something asks for it past the switches.
    await expect(t.start(thread, 'parallel', { selectedAgents: ['claude'], access: { web: false, projectId: project.id } })).rejects.toThrow('Not together with the workspace.');
    expect(new ConnectionStore(t.server.repo.db).onIn(thread)).toEqual({});
  });
});

describe('one workspace', () => {
  it('shows what goes on in it now', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('for i in 1 2 3; do echo line $i; done; sleep 30', 'Counting', 60) });
    await t.waitFor(() => t.steps(thread)[0], 'the step');
    const { id } = t.store.ofThread(thread)!;
    const detail = async () => (await at<{ machine: MachineDetail }>(t, `/api/machines/${id}`)).body.machine;
    await expect.poll(async () => (await detail()).lines).toBe('line 1\nline 2\nline 3\n');
    expect(await detail()).toMatchObject({ state: 'working', work: { agent: 'claude', why: 'Counting' }, steps: [{ state: 'running' }], size: { diskGb: 5 } });
    await at(t, '/api/machines/stop', 'POST', {});
    expect(await detail()).toMatchObject({ state: 'asleep', lines: '', steps: [{ state: 'stopped' }] });
    await t.finish(asked.id);
    expect(await at(t, '/api/machines/none')).toMatchObject({ status: 404 });
  });

  it('is off while it is asleep, wakes for a look at its files, and gives them out as files only', async () => {
    const t = await bootMachines();
    const { id } = await used(t, run('mkdir -p results; echo "<script>alert(1)</script>" > "results/a b.html"; echo ok'));
    await at(t, `/api/machines/${id}/stop`, 'POST', {});
    expect(t.areOn()).toEqual([]);
    expect(await at(t, `/api/machines/${id}/files?path=results`)).toMatchObject({ status: 409, body: { error: { problem: 'machine_asleep' } } });
    expect((await at(t, `/api/machines/${id}/wake`, 'POST', {})).body.machines).toMatchObject([{ state: 'awake' }]);
    expect((await at(t, `/api/machines/${id}/files?path=results`)).body).toMatchObject({ kind: 'folder', entries: [{ name: 'a b.html', kind: 'file' }], next: null });
    const file = `results/${encodeURIComponent('a b.html')}`;
    expect((await at(t, `/api/machines/${id}/files?path=${file}`)).body).toMatchObject({ kind: 'text' });
    expect(await at(t, `/api/machines/${id}/files?path=none`)).toMatchObject({ status: 404 });
    expect(await at(t, `/api/machines/${id}/files?path=results&from=-1`)).toMatchObject({ status: 400 });

    const res = await raw(t, `/api/machines/${id}/file?path=${file}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="a b.html"; filename*=UTF-8''a%20b.html`);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('<script>alert(1)</script>\n');
    expect((await raw(t, `/api/machines/${id}/file?path=none`)).status).toBe(404);
    expect((await raw(t, '/api/machines')).headers.get('content-security-policy')).toContain("script-src 'self'");
  });

  it('starts fresh with an empty one, and is gone when it is deleted', async () => {
    const t = await bootMachines();
    const { thread, id } = await used(t);
    const first = t.refOf(thread);
    expect((await at(t, `/api/machines/${id}/fresh`, 'POST', {})).body.machines).toMatchObject([{ id, state: 'asleep', bytes: 0 }]);
    expect(t.areThere()).toEqual([]);
    const asked = await t.start(thread, 'parallel', { selectedAgents: ['claude'], content: run('test -e results/a.txt || echo nothing') });
    await t.finish(asked.id);
    expect(t.messages(asked.id, 'reply')[0]!.content).toContain('nothing');
    expect(fs.existsSync(path.join(t.home, first, 'work/results/a.txt'))).toBe(false);

    expect((await at(t, `/api/machines/${id}`, 'DELETE')).body.machines).toEqual([]);
    expect(t.areThere()).toEqual([]);
    expect(t.server.repo.getThread(thread)!.machine).toMatchObject({ isOn: false });
    expect(await at(t, `/api/machines/${id}/stop`, 'POST', {})).toMatchObject({ status: 404 });
  });

  it('does not wake while another one is in use', async () => {
    const t = await bootMachines();
    const { id } = await used(t);
    const other = await t.withMachine('Another one');
    const asked = await t.start(other, 'parallel', { selectedAgents: ['grok'], content: run('sleep 30', 'Waiting', 60) });
    await t.waitFor(() => t.steps(other)[0], 'the step');
    expect(await at(t, `/api/machines/${id}/wake`, 'POST', {})).toMatchObject({ status: 409, body: { error: { problem: 'machine_in_use' } } });
    await t.api(`/api/runs/${asked.id}/stop`, 'POST', {});
  });
});

describe('files for a workspace', () => {
  const give = (t: MachineEngine, thread: string, name: string, body: BodyInit, type = 'application/octet-stream') =>
    raw(t, `/api/threads/${thread}/machine/files`, { method: 'POST', headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(name) }, body });

  it('are kept as they are, and go with the message', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const bytes = Buffer.from([0, 255, 13, 10, 0]);
    const res = await give(t, thread, '../Übersicht.xlsx', bytes);
    expect(res.status).toBe(201);
    const { file } = (await res.json()) as { file: { id: string } };
    expect(file).toEqual({ id: expect.stringMatching(/^g_[0-9a-f]{18}$/), messageId: null, name: 'Übersicht.xlsx', bytes: 5 });
    const { madeDir } = t.server.config.paths;
    expect(fs.readFileSync(path.join(madeDirOf(madeDir, thread), file.id))).toEqual(bytes);

    const send = (givenFiles: string[], agents = ['claude']) =>
      at<{ run: { id: string }; userMessage: { id: string } }>(t, `/api/threads/${thread}/runs`, 'POST', { content: 'Look at it', routing: 'manual', mode: 'parallel', selectedAgents: agents, givenFiles });
    expect(await send([file.id], ['claude', 'grok'])).toMatchObject({ status: 422, body: { error: { message: 'Your files go into the workspace. To use it, ask one AI that may, or a Relay.' } } });
    expect(await send(['g_none'])).toMatchObject({ status: 409 });
    expect(t.server.repo.listRuns(thread)).toEqual([]);
    const { body } = await send([file.id]);
    await t.finish(body.run.id);
    const given = [{ ...file, messageId: body.userMessage.id }];
    expect(t.events(body.run.id, 'run.started')[0]!.payload).toMatchObject({ givenFiles: given });
    expect((await at<object>(t, `/api/threads/${thread}`)).body).toMatchObject({ givenFiles: given });
    // It is part of a message now.
    await at(t, `/api/threads/${thread}/machine/files/${file.id}`, 'DELETE');
    expect(t.server.machines.givenIn(thread)).toEqual(given);
    expect(await send([file.id])).toMatchObject({ status: 409 });

    await t.api(`/api/threads/${thread}`, 'DELETE');
    await t.waitFor(() => !fs.existsSync(madeDirOf(madeDir, thread)), 'the end of the files');
  });

  it('stay out with a password or a key in them, as in every conversation', async () => {
    const key = `sk-ant-${'a1B2'.repeat(8)}`;
    const text = `the key is ${key}`;
    const about = '"notes.txt" seems to contain a secret (Anthropic key)';
    for (const [mode, refusal] of [['block', `The file ${about}, so it was not sent.`], ['redact', `The file ${about}, so it was not sent.`], ['warn', null], ['off', null]] as const) {
      const t = await bootMachines({ env: { SECRET_GUARD_MODE: mode } });
      const thread = await t.withMachine();
      const answer = async (name: string, body: BodyInit) => {
        const res = await give(t, thread, name, body);
        return { status: res.status, ...((await res.json()) as { notice?: string; error?: { code: string; message: string } }) };
      };
      const notes = await answer('notes.txt', text);
      expect(notes, mode).toMatchObject(refusal ? { status: 422, error: { code: 'SECRET_DETECTED', message: refusal } } : { status: 201 });
      expect(notes.notice, mode).toBe(mode === 'warn' ? `The file ${about}. It was sent as it is.` : undefined);
      // By its name, whatever is in it. What this is called there has no dot in front.
      expect(await answer('.env', 'A=1'), mode).toMatchObject(mode === 'off' ? { status: 201 } : { status: 422, error: { message: '".env" is a file for passwords or keys, so it was not sent.' } });
      expect(await answer('prices.csv', 'tea,3'), mode).toEqual({ status: 201, file: expect.objectContaining({ name: 'prices.csv' }) });
      const folder = madeDirOf(t.server.config.paths.madeDir, thread);
      expect(fs.readdirSync(folder), mode).toHaveLength({ block: 1, redact: 1, warn: 2, off: 3 }[mode]);
      expect(fs.readdirSync(folder).some((name) => fs.readFileSync(path.join(folder, name), 'utf8') === text), mode).toBe(!refusal);
    }
  });

  it('can be taken back before that, and leave nothing behind when they are too large', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    const { file } = (await (await give(t, thread, 'a', 'one')).json()) as { file: { id: string } };
    await at(t, `/api/threads/${thread}/machine/files/${file.id}`, 'DELETE');
    const folder = madeDirOf(t.server.config.paths.madeDir, thread);
    expect(fs.readdirSync(folder)).toEqual([]);
    expect((await give(t, thread, 'a', Buffer.alloc(25 * 1024 ** 2))).status).toBe(201);
    expect((await give(t, thread, 'b', Buffer.alloc(25 * 1024 ** 2 + 1))).status).toBe(413);
    expect(fs.readdirSync(folder)).toHaveLength(1);
  });

  it('come only as a file, only from the app itself, and only where a workspace is on', async () => {
    const t = await bootMachines();
    const thread = await t.withMachine();
    for (const type of ['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded', '']) expect((await give(t, thread, 'a', 'one', type)).status).toBe(415);
    const elsewhere = await raw(t, `/api/threads/${thread}/machine/files`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: 'https://example.com' }, body: 'one',
    });
    expect(elsewhere.status).toBe(403);
    // No other route takes one.
    const run = await raw(t, `/api/threads/${thread}/runs`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: '{}' });
    expect(run.status).toBe(415);
    expect((await give(t, t.thread().id, 'a', 'one')).status).toBe(409);
    expect((await give(t, 'none', 'a', 'one')).status).toBe(404);
  });
});

describe('a finished file', () => {
  it('goes out as a file, and only while it is there', async () => {
    const t = await bootMachines();
    const { thread, asked, id } = await used(t);
    const [answer] = t.messages(asked.id, 'reply');
    const folder = madeDirOf(t.server.config.paths.madeDir, thread);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'f1'), 'PDF');
    const of = { machineId: id, threadId: thread, runId: asked.id, messageId: answer!.id, digest: null };
    const here = t.store.addMade({ ...of, name: 'Preisliste „neu“.pdf', bytes: 3, stored: 'f1' }, 1);
    const large = t.store.addMade({ ...of, name: 'film.mp4', bytes: 340_000_000, stored: null }, 2);
    const { body } = await at<{ made: { id: string }[] }>(t, `/api/messages/${answer!.id}/steps`);
    expect({ made: body.made.slice(0, 2) }).toMatchObject({
      made: [{ id: here.id, name: 'Preisliste „neu“.pdf', isHere: true }, { id: large.id, isHere: false }],
    });
    const res = await raw(t, `/api/made/${here.id}`);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="Preisliste _neu_.pdf"; filename*=UTF-8''Preisliste%20%E2%80%9Eneu%E2%80%9C.pdf`);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(await res.text()).toBe('PDF');
    expect((await raw(t, `/api/made/${large.id}`)).status).toBe(404);
    fs.rmSync(path.join(folder, 'f1'));
    expect((await raw(t, `/api/made/${here.id}`)).status).toBe(404);
    expect((await raw(t, '/api/messages/none/steps')).status).toBe(404);
  });
});
