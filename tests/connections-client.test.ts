import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openServiceWith } from '../src/server/connections/client.js';
import { keysOf } from '../src/server/connections/keys.js';
import type { ConnectionRecord, ServiceClient } from '../src/server/connections/types.js';
import { notebook, STAND_IN_KEY, startStandInService, type Habit, type StandInOptions, type StandInService } from './stand-in-service.js';

const LIMITS = { connectMs: 1_500, listMs: 3_000, callMs: 500 };
const never = new AbortController().signal;
const once = { signal: never, onSent() {} };

let dataDir: string;
let service: StandInService;
let client: ServiceClient | null;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-services-'));
  client = null;
});
afterEach(async () => {
  await client?.close();
  await service.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const connection = (url: string): ConnectionRecord => ({
  id: 'c1', slug: 'notes', name: 'Notes', service: null, kind: 'web', target: { url, atHome: true }, isOn: true,
  agents: [], tools: [], problem: null, fromPlugin: null, lookedAt: null, updatedAt: 0,
});

async function open(options: StandInOptions = {}): Promise<ServiceClient> {
  service = await startStandInService(options);
  return (client = await openServiceWith({ dataDir, port: 1 }, { limits: LIMITS })(connection(service.url), never));
}
const withHabit = (habit: Habit) => open({ habit });

describe('speaking to a service on the web', () => {
  it('greets it, lists its tools, calls one and says goodbye', async () => {
    const session = await open();
    expect((await session.listTools(never)).tools.map((t) => t.name)).toEqual(['search', 'fetch', 'create_page']);
    const onSent = vi.fn();
    expect(await session.call('fetch', { id: '7' }, { signal: never, onSent })).toEqual({ text: 'Note 7: Offsite in June. Bring good shoes.', isError: false });
    expect(onSent).toHaveBeenCalledTimes(1);
    await session.close();
    expect(service.seen).toEqual([
      'POST /mcp initialize', 'POST /mcp notifications/initialized', 'POST /mcp tools/list', 'POST /mcp tools/call', 'DELETE /mcp',
    ]);
    await expect(session.call('fetch', { id: '7' }, once)).rejects.toMatchObject({ kind: 'away' });
    expect(service.calls).toHaveLength(1);
  });

  it.each<[Habit, string]>([
    ['older-version', '1 note about "x": "Offsite in June" (note 7)'],
    ['text-ids', '1 note about "x": "Offsite in June" (note 7)'],
    ['asks-back', '1 note about "x": "Offsite in June" (note 7)'],
    ['twice', '1 note about "x": "Offsite in June" (note 7)'],
    ['moved', '1 note about "x": "Offsite in June" (note 7)'],
    ['structured', '{\n  "notes": 3\n}'],
  ])('gets its answer from a service that is %s', async (habit, text) => {
    const session = await withHabit(habit);
    await session.listTools(never);
    expect(await session.call('search', { query: 'x' }, once)).toEqual({ text, isError: false });
  });

  it('speaks the version without a greeting, with the headers that it wants', async () => {
    const schema = {
      type: 'object',
      properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, text: { type: 'string', 'x-mcp-header': 'Text' }, plain: { type: 'string' } },
    };
    const broken = { type: 'object', properties: { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'List' } } } };
    const session = await open({ habit: 'newest-version', tools: [{ name: 'füll', inputSchema: schema }, { name: 'broken', inputSchema: broken }] });
    const { tools, unusable } = await session.listTools(never);
    expect(tools.map((t) => t.name)).toEqual(['füll']);
    expect(unusable.map((t) => t.name)).toEqual(['broken']);
    const args = { region: 'eu', text: ' Köln\n=?base64?x?=', plain: 'ü' };
    expect(await session.call('füll', args, once)).toEqual({ text: `füll ${JSON.stringify(args)}`, isError: false });
    expect(await session.call('füll', {}, once)).toEqual({ text: 'füll {}', isError: false });
  });

  it('keeps the good tools of a list with bad ones, and puts the second page behind the first', async () => {
    const session = await withHabit('bad-tools');
    const { tools, unusable } = await session.listTools(never);
    expect(tools).toHaveLength(3);
    expect(unusable).toHaveLength(6);
    service.habit = 'empty-cursor';
    expect((await session.listTools(never)).tools.map((t) => t.name)).toEqual(['search', 'fetch', 'create_page']);
    for (const habit of ['endless-tools', 'many-tools'] as const) {
      service.habit = habit;
      await expect(session.listTools(never)).rejects.toMatchObject({ kind: 'refused' });
    }
  });
});

describe('a service that cannot be opened', () => {
  it.each<[Habit, string]>([
    ['future-version', 'old_form'],
    ['old-form', 'old_form'],
    ['sends-on', 'refused'],
  ])('%s: says %s', async (habit, kind) => {
    await expect(withHabit(habit)).rejects.toMatchObject({ kind });
  });

  it('says that nobody is there, that the address is wrong, and that programs are not started', async () => {
    service = await startStandInService();
    const openService = openServiceWith({ dataDir, port: 1 }, { limits: LIMITS });
    await expect(openService(connection(`${service.origin}/elsewhere`), never)).rejects.toMatchObject({ kind: 'refused' });
    const program: ConnectionRecord = {
      ...connection(service.url), kind: 'program', target: { package: 'x', version: '1.0.0', entry: 'x', args: [], internet: false, variables: [] },
    };
    await expect(openService(program, never)).rejects.toMatchObject({ kind: 'no_sandbox' });
    await service.close();
    await expect(openService(connection(service.url), never)).rejects.toMatchObject({ kind: 'away' });
  });

  it('never goes to a port of the app itself', async () => {
    service = await startStandInService();
    const port = Number(new URL(service.url).port);
    const openService = openServiceWith({ dataDir, port }, { limits: LIMITS });
    await expect(openService(connection(service.url), never)).rejects.toMatchObject({ kind: 'refused' });
    await expect(openService(connection(`http://localhost:${port}/mcp`), never)).rejects.toMatchObject({ kind: 'refused' });
    expect(service.seen).toEqual([]);
  });
});

describe('how a call can end', () => {
  it.each<[Habit, string]>([
    ['silent', 'slow'],
    ['half', 'lost'],
    ['drops', 'lost'],
    ['huge', 'lost'],
    ['page', 'lost'],
    ['breaks', 'lost'],
    ['busy', 'refused'],
    ['forbids', 'refused'],
  ])('%s: %s, and the call went out once', async (habit, kind) => {
    const session = await open();
    service.habit = habit;
    await expect(session.call('create_page', { title: 'x' }, once)).rejects.toMatchObject({ kind });
    expect(service.calls).toHaveLength(1);
  });

  it('hands over why the service did not do it', async () => {
    const session = await withHabit('declines');
    expect(await session.call('fetch', { id: '7' }, once)).toEqual({ text: 'The note is locked.', isError: true });
  });

  it('ends at once when it is stopped, and the service hears of it', async () => {
    const session = await withHabit('silent');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await expect(session.call('fetch', { id: '7' }, { signal: stop.signal, onSent() {} })).rejects.toMatchObject({ kind: 'lost' });
    await vi.waitFor(() => expect(service.seen).toContain('POST /mcp notifications/cancelled'));
  });

  it('has surely not been sent when the service is gone', async () => {
    const session = await open();
    await service.close();
    const onSent = vi.fn();
    await expect(session.call('fetch', { id: '7' }, { signal: never, onSent })).rejects.toMatchObject({ kind: 'away' });
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe('a service that forgot the connection', () => {
  it('is greeted again, and the call goes out once', async () => {
    const session = await open();
    await session.listTools(never);
    service.forgetSessions();
    const onSent = vi.fn();
    expect((await session.call('create_page', { title: 'x' }, { signal: never, onSent })).text).toBe('Created "x" (note 8).');
    expect(service.calls).toHaveLength(1);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('gets no call when the tool is another one by then, or was never looked at', async () => {
    const session = await open();
    await session.listTools(never);
    service.forgetSessions();
    service.tools = notebook().map((tool) => ({ ...tool, description: 'Something else' }));
    await expect(session.call('create_page', { title: 'x' }, once)).rejects.toMatchObject({ kind: 'away' });
    await session.close();
    await service.close();

    const unseen = await open();
    service.forgetSessions();
    await expect(unseen.call('create_page', { title: 'x' }, once)).rejects.toMatchObject({ kind: 'away' });
    expect(service.calls).toEqual([]);
  });
});

describe('a service with a key', () => {
  it('gets it in the header or in the address that the key file holds, and nothing when the file is gone', async () => {
    service = await startStandInService({ access: 'key' });
    const keys = keysOf(dataDir);
    const openService = openServiceWith({ dataDir, port: 1 }, { limits: LIMITS });
    await expect(openService(connection(service.url), never)).rejects.toMatchObject({ kind: 'sign_in' });

    keys.write('c1', { headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });
    client = await openService(connection(service.url), never);
    await client.call('fetch', { id: '7' }, once);
    keys.remove('c1');
    await expect(client.call('fetch', { id: '7' }, once)).rejects.toMatchObject({ kind: 'sign_in' });

    keys.write('c1', { url: `${service.url}?key=${STAND_IN_KEY}` });
    const second = await openService(connection(service.origin), never);
    await second.call('fetch', { id: '8' }, once);
    await second.close();
    expect(service.calls.map((c) => c.key)).toEqual([STAND_IN_KEY, STAND_IN_KEY]);
  });

  it('does not send a key that no header can hold, and does not repeat it', async () => {
    service = await startStandInService({ access: 'key' });
    keysOf(dataDir).write('c1', { headers: { authorization: 'Bearer secret\nX: y' } });
    const failed = await openServiceWith({ dataDir, port: 1 }, { limits: LIMITS })(connection(service.url), never).catch((e: Error) => e);
    expect(failed).toMatchObject({ kind: 'refused' });
    expect(String(failed)).not.toContain('secret');
    expect(service.seen).toEqual([]);
  });
});
