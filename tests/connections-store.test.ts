import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { splitAddress } from '../src/server/connections/address.js';
import { keysOf } from '../src/server/connections/keys.js';
import { ConnectionStore, freeToolsFor } from '../src/server/connections/store.js';
import { removeConnection, Widen } from '../src/server/connections/store-widen.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { TOOL_LIMITS, type CallState } from '../src/shared/connections.js';
import { KNOWN_SERVICES } from '../src/shared/known-services.js';
import { connect, CREATE, offers, openWorld, SEARCH, type ConnectionsWorld } from './connections-harness.js';

let w: ConnectionsWorld;
let now: number;
beforeEach(() => {
  now = Date.now();
  w = openWorld(() => now);
});
afterEach(() => w.close());

const PASSWORD = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
const toolOf = (connection: ConnectionRecord, name: string) => connection.tools.find((tool) => tool.name === name)!;
const ruleOf = (id: string, name: string) => toolOf(w.store.get(id)!, name).rule;

describe('a new connection', () => {
  it('is off, not finished and used by nobody, and each step brings it on', () => {
    const { store, widen } = w;
    const { id } = widen.add({ slug: 'notes', name: 'Notes', service: null, kind: 'web', target: { url: 'https://notes.example.com/mcp' }, fromPlugin: null });
    expect(store.get(id)).toMatchObject({ slug: 'notes', isOn: false, agents: [], tools: [], problem: { kind: 'not_finished' } });
    store.setProblem(id, null);
    store.setProblem(id, 'away');
    expect(store.get(id)!.problem!.kind).toBe('not_finished');

    const shown = store.takeNews(id, offers(SEARCH, CREATE))!;
    expect(shown.tools.map(({ rule, news }) => [rule, news])).toEqual([['off', 'new'], ['off', 'new']]);
    expect(shown.lookedAt).toBeGreaterThan(0);
    expect(widen.saveTools(id, [{ name: 'search', digest: shown.tools[0]!.digest, rule: 'free', looks: false }], shown.updatedAt)).toBe('saved');
    expect(store.get(id)!.tools).toMatchObject([{ rule: 'free', looks: false }, { rule: 'off', news: 'new' }]);
    expect(store.get(id)!.tools[0]).not.toHaveProperty('news');
    expect(store.usable()).toEqual([]);
    widen.setAgents(id, ['grok', 'grok', 'claude'], store.get(id)!.updatedAt);
    widen.turnOn(id);
    expect(store.usable()).toEqual([{ id, name: 'Notes', agents: ['grok', 'claude'] }]);
    expect(store.get(id)!.problem).toBeNull();
  });

  it('gets a front part of its own, and there are never too many', () => {
    const slugs = Array.from({ length: TOOL_LIMITS.connections }, () => connect(w.db).slug);
    expect(slugs.slice(0, 3)).toEqual(['notes', 'notes2', 'notes3']);
    expect(new Set(slugs).size).toBe(TOOL_LIMITS.connections);
    expect(() => connect(w.db)).toThrow(`You can have ${TOOL_LIMITS.connections} connections.`);
  });

  it('has a name in which nothing is hidden', () => {
    expect(connect(w.db, { name: `My\u202e notes\n${'x'.repeat(100)}` }).name).toMatch(/^My notes x+…$/);
  });

  it('never has a key in the address that the database holds', () => {
    const secret = ['https://x.example.com/s/9f8e7d6c5b4a/mcp', 'https://x.example.com/mcp?k=1', 'https://x.example.com/mcp#a', 'https://u:p@x.example.com/mcp', 'https://x.example.com/AbC'];
    for (const address of secret) {
      expect(splitAddress(address)).toEqual({ target: { url: 'https://x.example.com', restInKeys: true }, keys: { url: address } });
      expect(() => connect(w.db, { url: address })).toThrow('belongs into the file with the keys');
    }
    for (const url of [...KNOWN_SERVICES.map((known) => known.url), 'http://homeassistant.local:8123/api/mcp']) {
      expect(splitAddress(url)).toEqual({ target: { url }, keys: {} });
    }
  });
});

describe('what the owner changes on the Mac', () => {
  it('counts only for what was shown there', () => {
    const { id, updatedAt, tools } = connect(w.db);
    w.elsewhere.store.lower(id, { tools: { search: 'off' } });
    const change = { name: 'create-page', digest: toolOf(w.store.get(id)!, 'create-page').digest, rule: 'free' as const };
    expect(w.widen.saveTools(id, [change], updatedAt)).toBe('changed_meanwhile');
    expect(w.widen.setAgents(id, ['claude'], updatedAt)).toBe('changed_meanwhile');
    expect([ruleOf(id, 'search'), ruleOf(id, 'create-page')]).toEqual(['off', 'ask']);

    const fresh = w.store.get(id)!.updatedAt;
    expect(w.widen.saveTools(id, [{ ...change, digest: tools[0]!.digest }], fresh)).toBe('changed_meanwhile');
    expect(w.widen.saveTools(id, [change], fresh)).toBe('saved');
    expect([ruleOf(id, 'search'), ruleOf(id, 'create-page')]).toEqual(['off', 'free']);
    expect(w.widen.saveTools('none', [], 0)).toBe('changed_meanwhile');
  });

  it('is not undone by a second save in the same moment', () => {
    const { id, updatedAt } = connect(w.db);
    now = updatedAt - 10_000;
    expect(w.widen.setAgents(id, ['claude'], updatedAt)).toBe('saved');
    expect(w.elsewhere.widen.setAgents(id, ['claude', 'grok'], updatedAt)).toBe('changed_meanwhile');
    expect(w.store.get(id)!.agents).toEqual(['claude']);
  });

  it('ends the news of a tool, and one that is gone leaves the list', () => {
    const { id } = connect(w.db, { rules: 'free' });
    const changed = w.store.takeNews(id, offers({ ...SEARCH, description: 'Finds pages, and more.' }))!;
    expect(changed.tools).toMatchObject([{ rule: 'off', news: 'changed', before: { description: 'Finds pages.' } }, { rule: 'off', news: 'gone' }]);
    expect(w.store.takeNews(id, offers({ ...SEARCH, description: 'Finds pages, and more.' }))!.updatedAt).toBe(changed.updatedAt);
    const changes = changed.tools.map(({ name, digest }) => ({ name, digest, rule: 'ask' as const }));
    expect(w.widen.saveTools(id, changes, changed.updatedAt)).toBe('saved');
    const after = w.store.get(id)!.tools;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ rule: 'ask', description: 'Finds pages, and more.' });
    expect(after[0]).not.toHaveProperty('before');
  });

  it('never opens a tool that agents cannot use', () => {
    const odd = { ...CREATE, inputSchema: { type: 'object', properties: { 'a b': {} } } };
    const { id } = connect(w.db, { tools: [odd], rules: 'free' });
    expect(toolOf(w.store.get(id)!, 'create-page')).toMatchObject({ rule: 'off', unusable: expect.stringContaining('a b') });
  });
});

describe('taking something away', () => {
  it('works at once and never gives more', () => {
    const { id } = connect(w.db, { rules: { search: 'free', 'create-page': 'off' }, agents: ['claude', 'grok'] });
    const thread = w.thread();
    w.widen.switchOn(thread, id);
    expect(w.store.lower(id, { tools: { search: 'ask', 'create-page': 'ask', none: 'ask' }, withoutAgents: ['grok', 'codex'] })).toMatchObject({
      agents: ['claude'],
      tools: [{ name: 'search', rule: 'ask' }, { name: 'create-page', rule: 'off' }],
      isOn: true,
    });
    expect(w.store.lower(id, { tools: { search: 'free' as never } }).tools[0]!.rule).toBe('ask');
    expect(w.elsewhere.store.usable()).toHaveLength(1);
    expect(w.store.lower(id, { isOn: false }).isOn).toBe(false);
    expect(w.store.lower(id, { isOn: true as never }).isOn).toBe(false);
    expect(w.elsewhere.store.usable()).toEqual([]);
    expect(() => w.store.lower('none', {})).toThrow('not there any more');
  });

  it('is not undone in any conversation when the owner allows more again on the Mac', () => {
    const [notes, mail] = [connect(w.db), connect(w.db, { name: 'Mail' })];
    const thread = w.thread();
    for (const connection of [notes, mail]) {
      w.widen.switchOn(thread, connection.id);
      for (const tool of ['search', 'create-page']) {
        const call = w.ask(connection, thread, { tool });
        expect(w.widen.allow(call.id, call.digest, 'always', 'iPhone')).toBe('taken');
      }
    }
    const always = (id: string) => w.store.onIn(thread)[id]?.map((key) => key.split('#')[0]);
    expect([always(notes.id), always(mail.id)]).toEqual([['search', 'create-page'], ['search', 'create-page']]);

    const askAgain = () => {
      const { tools, updatedAt } = w.store.get(notes.id)!;
      expect(w.widen.saveTools(notes.id, tools.map(({ name, digest }) => ({ name, digest, rule: 'ask' })), updatedAt)).toBe('saved');
    };
    w.elsewhere.store.lower(notes.id, { tools: { 'create-page': 'off', search: 'ask' } });
    askAgain();
    expect(always(notes.id)).toEqual(['search']);
    w.store.takeNews(notes.id, offers({ ...SEARCH, description: 'Finds more.' }, CREATE));
    w.store.takeNews(notes.id, offers(SEARCH, CREATE));
    askAgain();
    expect(always(notes.id)).toEqual([]);

    const again = w.ask(notes, thread, { tool: 'search' });
    expect(w.widen.allow(again.id, again.digest, 'always', 'iPhone')).toBe('taken');
    const { updatedAt } = w.store.get(notes.id)!;
    w.widen.saveTools(notes.id, [{ name: 'search', digest: toolOf(notes, 'search').digest, rule: 'off' }], updatedAt);
    askAgain();
    expect(always(notes.id)).toEqual([]);

    w.store.lower(notes.id, { isOn: false });
    w.widen.turnOn(notes.id);
    expect(always(notes.id)).toBeUndefined();
    expect(always(mail.id)).toEqual(['search', 'create-page']);
  });

  it('counts for the conversation in which it was done', () => {
    const connection = connect(w.db);
    const [here, there] = [w.thread(), w.thread()];
    expect(w.widen.switchOn(here, connection.id)).toBe(true);
    expect(w.widen.switchOn(there, connection.id)).toBe(true);
    expect(w.widen.switchOn('none', connection.id)).toBe(false);
    const repo = new Repository(w.db);
    expect(repo.getThread(here)!.connections).toEqual([connection.id]);
    w.store.switchOff(here, connection.id);
    expect(w.store.onIn(here)).toEqual({});
    expect(repo.getThread(here)).not.toHaveProperty('connections');
    expect(w.store.onIn(there)).toEqual({ [connection.id]: [] });
    w.store.lower(connection.id, { isOn: false });
    expect(w.widen.switchOn(here, connection.id)).toBe(false);
  });

  it.each<[string, (id: string, thread: string) => void]>([
    ['the conversation', (id, thread) => w.store.switchOff(thread, id)],
    ['the connection', (id) => w.store.lower(id, { isOn: false })],
    ['the agent', (id) => w.store.lower(id, { withoutAgents: ['claude'] })],
    ['the tool', (id) => w.store.lower(id, { tools: { 'create-page': 'off' } })],
    ['the whole connection', (id) => w.widen.remove(id)],
  ])('ends the question that waits: %s', (_what, close) => {
    const connection = connect(w.db);
    const thread = w.thread();
    w.widen.switchOn(thread, connection.id);
    const call = w.ask(connection, thread);
    const allowed = w.ask(connection, thread, { state: 'allowed' });
    const other = w.ask(connection, thread, { state: 'running' });
    close(connection.id, thread);
    expect(w.store.call(call.id)).toMatchObject({ state: 'refused', reason: 'switched_off' });
    expect(w.store.call(allowed.id)!.state).toBe('refused');
    expect(w.store.call(other.id)!.state).toBe('running');
    expect(w.widen.allow(call.id, call.digest, 'always', 'iPhone')).toBe('over');
    expect(w.store.onIn(thread)[connection.id] ?? []).toEqual([]);
  });

  it('deletes the keys with the connection, and its record stays', async () => {
    const connection = connect(w.db);
    const thread = w.thread();
    w.widen.switchOn(thread, connection.id);
    const call = w.ask(connection, thread, { state: 'done' });
    const config = { dataDir: path.join(w.root, 'data'), sandboxDir: path.join(w.root, 'sandbox'), paths: { machinesDir: path.join(w.root, 'vm') } };
    keysOf(config.dataDir).write(connection.id, { headers: { authorization: 'Bearer something-secret' } });
    await removeConnection(connection, { config, db: w.db });
    expect(w.store.list()).toEqual([]);
    expect(w.store.onIn(thread)).toEqual({});
    expect(fs.readdirSync(path.join(config.dataDir, 'connections'))).toEqual([]);
    expect(w.store.call(call.id)).toMatchObject({ connectionName: 'Notes', state: 'done' });
  });
});

describe('the yes of the owner', () => {
  const waitingCall = (over: Parameters<ConnectionsWorld['ask']>[2] = {}) => {
    const connection = connect(w.db);
    const thread = w.thread();
    w.widen.switchOn(thread, connection.id);
    return { connection, thread, call: w.ask(connection, thread, { untilAt: now + 1_000, ...over }) };
  };

  it('counts once, for exactly this step, also when it comes from two devices', () => {
    const { call } = waitingCall();
    expect(w.widen.allow(call.id, 'another', 'once', 'iPhone')).toBe('other');
    expect(w.widen.allow(call.id, call.digest, 'once', 'iPhone')).toBe('taken');
    expect(w.elsewhere.widen.allow(call.id, call.digest, 'once', 'Mac')).toBe('already');
    expect(w.store.call(call.id)).toMatchObject({ state: 'allowed', decidedBy: 'owner', decidedOn: 'iPhone', decidedAt: now });
    expect(w.widen.allow('none', call.digest, 'once', 'iPhone')).toBe('over');
  });

  it('holds for this copy of the tool in this conversation when it is "always"', () => {
    const { connection, thread, call } = waitingCall();
    expect(w.widen.allow(call.id, call.digest, 'always', 'iPhone')).toBe('taken');
    const tool = toolOf(connection, 'create-page');
    expect(w.store.onIn(thread)).toEqual({ [connection.id]: [`create-page#${tool.digest}`] });
    expect(w.widen.switchOn(thread, connection.id)).toBe(true);
    expect(w.store.onIn(thread)[connection.id]).toHaveLength(1);
    w.store.switchOff(thread, connection.id);
    w.widen.switchOn(thread, connection.id);
    expect(w.store.onIn(thread)[connection.id]).toEqual([]);
  });

  it('comes too late after the time, and after a No', () => {
    const late = waitingCall().call;
    now += 1_000;
    expect(w.widen.allow(late.id, late.digest, 'once', 'iPhone')).toBe('over');
    expect(w.store.call(late.id)!.state).toBe('waiting');
    const { call } = waitingCall();
    w.store.move(call.id, ['waiting'], 'refused', { reason: 'said_no', decidedBy: 'owner', words: 'Not now' });
    expect(w.widen.allow(call.id, call.digest, 'once', 'iPhone')).toBe('already');
    const { call: stopped } = waitingCall();
    w.store.move(stopped.id, ['waiting'], 'stopped', { reason: 'program_gone' });
    expect(w.widen.allow(stopped.id, stopped.digest, 'once', 'iPhone')).toBe('over');
  });

  it('does not count for a tool that changed meanwhile', () => {
    const { connection, call } = waitingCall();
    w.store.takeNews(connection.id, offers(SEARCH, { ...CREATE, description: 'Writes a page and sends it.' }));
    expect(w.store.call(call.id)).toMatchObject({ state: 'refused', reason: 'tool_changed' });
    expect(w.widen.allow(call.id, call.digest, 'once', 'iPhone')).toBe('over');
  });

  it('is asked for again in all three places before the step goes out', () => {
    const { connection, thread, call } = waitingCall({ untilAt: null });
    w.widen.allow(call.id, call.digest, 'once', 'iPhone');
    const isFine = () => w.store.objection(w.store.call(call.id)!) === null;
    expect(w.store.objection(call)).toBeNull();
    expect(w.store.objection({ ...call, argsJson: '{"title":"Other"}' })).toBe('tool_changed');
    w.store.setProblem(connection.id, 'sign_in');
    expect(w.store.begin(call.id, ['allowed'], isFine)).toBe(false);
    expect(w.store.objection(call)).toBe('sign_in');
    w.store.setProblem(connection.id, null);
    expect(w.store.begin(call.id, ['allowed'], isFine)).toBe(true);
    expect(w.store.begin(call.id, ['allowed'], isFine)).toBe(false);
    expect(w.store.call(call.id)).toMatchObject({ state: 'running', sentAt: expect.any(Number) });
    expect(w.store.sameChange(thread, call.digest)!.id).toBe(call.id);
    expect(w.store.changedIn('run-1').map(({ id }) => id)).toEqual([call.id]);
  });
});

describe('the record', () => {
  it('forgets passwords in what was asked at every end, and keeps the digest', () => {
    const connection = connect(w.db);
    const args = { title: `Use ${PASSWORD}`, content: JSON.stringify({ deep: PASSWORD }), list: [{ [PASSWORD]: 1 }] };
    const ends: CallState[] = ['done', 'failed', 'refused', 'stopped', 'unknown'];
    for (const state of ends) {
      const call = w.ask(connection, w.thread(), { args });
      expect(w.store.call(call.id)!.argsJson).toContain(PASSWORD);
      expect(w.store.move(call.id, ['waiting'], state)).toBe(true);
      const after = w.store.call(call.id)!;
      expect(after.argsJson).not.toContain(PASSWORD);
      expect(JSON.parse(after.argsJson)).toHaveProperty('title', 'Use [REDACTED:github_token]');
      expect(after).toMatchObject({ digest: call.digest, endedAt: expect.any(Number) });
      expect(w.store.call(w.ask(connection, w.thread(), { args, state }).id)!.argsJson).not.toContain(PASSWORD);
    }
    const open = (['waiting', 'allowed', 'running'] as const).map((state) => w.ask(connection, w.thread(), { args, state }));
    w.store.recover(now);
    expect(open.map(({ id }) => w.store.call(id)!.argsJson).join()).not.toContain(PASSWORD);
  });

  it('forgets everything that was asked when a key goes from one value into the next', () => {
    // In two pieces, so that no check takes this file for one with a key.
    const [begin, lines] = [['-----BEG', 'IN PRIVATE KEY-----'].join(''), 'MadeUpForThisTest'.repeat(8)];
    const call = w.ask(connect(w.db), w.thread(), { args: { title: [begin], content: lines, pages: 2 } });
    w.store.move(call.id, ['waiting'], 'refused');
    expect(JSON.parse(w.store.call(call.id)!.argsJson)).toEqual({ title: ['[REDACTED]'], content: '[REDACTED]', pages: 2 });
  });

  it('says after a new start what became of each open step', () => {
    const connection = connect(w.db);
    const thread = w.thread();
    const rows = [
      w.ask(connection, thread),
      w.ask(connection, thread, { state: 'allowed' }),
      w.ask(connection, thread, { state: 'running', looks: true }),
      w.ask(connection, thread, { state: 'running' }),
      w.ask(connection, thread, { state: 'done', endedAt: now - 91 * 86_400_000, resultText: 'old', resultChars: 3 }),
      w.ask(connection, thread, { state: 'done', endedAt: now - 89 * 86_400_000, resultText: 'new', resultChars: 3 }),
    ];
    expect(w.store.waiting()).toEqual([{ threadId: thread, calls: 1 }]);
    expect(new Repository(w.db).listThreadSummaries()[0]).toMatchObject({ waitingCalls: 1 });
    w.elsewhere.store.recover(now);
    expect(w.store.callsOf(thread).map(({ id, state, reason, resultText }) => [id, state, reason, resultText])).toEqual([
      [rows[0]!.id, 'stopped', 'restarted', null],
      [rows[1]!.id, 'stopped', 'restarted', null],
      [rows[2]!.id, 'failed', 'lost', null],
      [rows[3]!.id, 'unknown', 'lost', null],
      [rows[4]!.id, 'done', null, null],
      [rows[5]!.id, 'done', null, 'new'],
    ]);
    expect(w.store.waiting()).toEqual([]);
    expect(new Repository(w.db).listThreadSummaries()[0]).not.toHaveProperty('waitingCalls');
  });

  it('goes with its conversation', () => {
    const connection = connect(w.db);
    const thread = w.thread();
    w.ask(connection, thread);
    new Repository(w.db).deleteThread(thread);
    expect(w.db.all('SELECT 1 FROM tool_calls')).toEqual([]);
  });
});

describe('a database that was there before', () => {
  it('gets its tables, also when a later part of the app came first, and keeps everything else', () => {
    const migrations = path.resolve('src/server/db/migrations');
    const without = path.join(w.root, 'migrations');
    fs.cpSync(migrations, without, { recursive: true, filter: (file) => !file.endsWith('012_connections.sql') });
    const file = path.join(w.root, 'old/ai-collab.db');
    const old = new DbClient(file, { migrationsDir: without });
    const before = new Repository(old).createThread({ title: 'Heating' });
    new Repository(old).createSession({ tokenHash: 'h', deviceLabel: 'iPhone', expiresAt: now + 60_000 });
    old.close();

    const db = new DbClient(file);
    try {
      const repo = new Repository(db);
      expect(repo.getThread(before.id)).toEqual(before);
      expect(repo.listThreadSummaries()[0]).not.toHaveProperty('waitingCalls');
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
      const { id } = connect(db);
      new Widen(db).switchOn(before.id, id);
      expect(repo.getThread(before.id)).toEqual({ ...before, connections: [id] });
    } finally {
      db.close();
    }
  });
});

describe('what a scheduled task may use without the owner', () => {
  it('is only what runs without asking, for this agent, in this copy', () => {
    const notes = connect(w.db, { rules: { search: 'free', 'create-page': 'ask' }, agents: ['claude'] });
    const mail = connect(w.db, { name: 'Mail', rules: 'free' });
    const search = `${notes.id}:search#${toolOf(notes, 'search').digest}`;
    expect(freeToolsFor(w.db, 'claude', [notes.id])).toEqual([search]);
    expect(freeToolsFor(w.db, 'grok', [notes.id])).toEqual([]);
    expect(freeToolsFor(w.db, 'claude', [notes.id, mail.id])).toHaveLength(3);
    w.store.takeNews(notes.id, offers({ ...SEARCH, title: 'Find' }, CREATE));
    expect(freeToolsFor(w.db, 'claude', [notes.id])).toEqual([]);
    w.store.lower(mail.id, { isOn: false });
    expect(freeToolsFor(w.db, 'claude', [mail.id])).toEqual([]);
  });
});

describe('what gives more', () => {
  const ALLOWED = ['scripts/connections.ts', 'src/server/connections/mac-page.ts', 'src/server/routes/connections.ts'];
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? sources(file) : /\.[mc]?[jt]sx?$/.test(entry.name) ? [file] : [];
    });

  it('is reached only from the page on the Mac and from the routes that check a proof', () => {
    const files = ['src', 'scripts', 'bin'].flatMap((dir) => (fs.existsSync(dir) ? sources(dir) : []));
    const named = files.filter((file) => /store-widen(?:\.js|\.ts)?['"]/.test(fs.readFileSync(file, 'utf8')));
    expect(named.filter((file) => !ALLOWED.includes(file))).toEqual([]);
  });

  it('is written to the database in no other place', () => {
    const own = ['src/server/connections/store.ts', 'src/server/connections/store-widen.ts'];
    const writes = /(?:INSERT\s+INTO|UPDATE)\s+connections\b|SET[^;`'"]*\bconnections_json\s*=/i;
    expect(sources('src').filter((file) => writes.test(fs.readFileSync(file, 'utf8')))).toEqual(own.sort());
  });

  it('is not among what the store of the app can do', () => {
    const names = Object.getOwnPropertyNames(ConnectionStore.prototype);
    for (const name of ['add', 'saveTools', 'setAgents', 'turnOn', 'switchOn', 'allow', 'remove']) expect(names).not.toContain(name);
  });
});
