import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keysOf } from '../src/server/connections/keys.js';
import { openMacPage } from '../src/server/connections/mac-page.js';
import { TOOL_LIMITS } from '../src/shared/connections.js';
import { Widen } from '../src/server/connections/store-widen.js';
import { backupDatabase } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { KNOWN_SERVICES, type KnownService } from '../src/shared/known-services.js';
import { connect } from './connections-harness.js';
import { openMac, send, Visitor, type VisitedMac } from './mac-page-visitor.js';
import { answerAt, notebook, STAND_IN_KEY, startStandInService, type StandInOptions, type StandInService } from './stand-in-service.js';

let mac: VisitedMac;
let service: StandInService | undefined;

beforeEach(async () => {
  mac = await openMac();
});
afterEach(async () => {
  await mac.close();
  await service?.close();
  service = undefined;
});

const only = () => mac.store.list()[0]!;
/** The address to which the service sends the browser after the owner's answer. */
const backFrom = async (signInUrl: string, answer: 'yes' | 'no' = 'yes'): Promise<string> =>
  `${new URL(mac.page.url).origin}/back?${(await answerAt(signInUrl, answer)).toString()}`;
/** From the start of the page to the first answer of the service. */
async function connectTo(options: StandInOptions = {}, name = 'Notes'): Promise<Visitor> {
  service = await startStandInService(options);
  await mac.visitor.press('Connect a service');
  await mac.visitor.press('Another address');
  return mac.visitor.press('Connect', { address: service.url, name, home: true });
}

/** Something at home that takes requests and never answers, except for turning away whoever comes without a key. */
async function startSilent(turnsAway: (request: http.IncomingMessage) => boolean = () => false): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((request, response) => void (turnsAway(request) && response.writeHead(401).end())).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
/** Sends a form that takes its time, stops that, and looks where it leads. */
async function stopped(to: string, fields: Record<string, string> = {}, meanwhile = async (): Promise<unknown> => undefined): Promise<void> {
  const { origin } = new URL(mac.page.url);
  const headers = { origin, 'content-type': 'application/x-www-form-urlencoded' };
  const { headers: { location } } = await send(mac.page.url + to, { method: 'POST', headers, body: new URLSearchParams(fields).toString() });
  expect(location).toContain('/wait/');
  await meanwhile();
  await send(`${origin}${location}/stop`, { method: 'POST', headers });
  const { body } = await send(origin + location!);
  expect(body).not.toContain('/stop"');
  await mac.visitor.open(origin + location!);
}

describe('the address of the page', () => {
  const [host, base] = [() => new URL(mac.page.url).host, () => new URL(mac.page.url).pathname];

  it('is random, on this computer only, and its rules let nothing in', async () => {
    expect(mac.page.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}\/$/);
    const { status, headers, body } = await send(mac.page.url);
    expect(status).toBe(200);
    expect(headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(headers['referrer-policy']).toBe('same-origin');
    expect(headers['cache-control']).toBe('no-store');
    expect(body).not.toMatch(/<script|<img|<link|\son\w+=/i);
  });

  it('answers nobody who does not have it', async () => {
    const origin = new URL(mac.page.url).origin;
    for (const at of ['/', '/new', `${base().slice(0, -2)}/`, '/back/x']) {
      const { status, body } = await send(origin + at);
      expect(status).toBe(404);
      expect(body).not.toContain(base().slice(1, -1));
    }
  });

  it('answers only under its own name', async () => {
    for (const name of [`localhost:${new URL(mac.page.url).port}`, 'example.org', '127.0.0.1', `${host()}.`]) {
      const { status, body } = await send(mac.page.url, { headers: { host: name } });
      expect([400, 403]).toContain(status);
      expect(body).not.toContain('Connections');
    }
  });

  it('takes forms only from itself', async () => {
    const [connection] = [only];
    await connectTo();
    const form = (headers: Record<string, string>) =>
      send(`${mac.page.url}c/${connection().id}/remove`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: '' });
    for (const headers of [{}, { origin: 'null' }, { origin: 'http://127.0.0.1:1' }, { origin: 'https://example.org' }, { origin: `http://localhost:${new URL(mac.page.url).port}` }] as Record<string, string>[]) {
      expect((await form(headers)).status).toBe(403);
    }
    expect(mac.store.list()).toHaveLength(1);
    expect((await form({ origin: new URL(mac.page.url).origin })).status).toBe(303);
    expect(mac.store.list()).toHaveLength(0);
  });

  it('leads the browser in once from an address that others may read', async () => {
    const first = await send(mac.page.once);
    expect(first.status).toBe(303);
    expect(new URL(first.headers.location!, mac.page.once).href).toBe(mac.page.url);
    expect((await send(mac.page.once)).status).toBe(404);
  });

  it('can be gone back to everywhere, because no page is only the answer to a form', async () => {
    const at = await connectTo();
    const create = only().tools[2]!;
    for (const [button, typed, title] of [
      ['Go on', { [`rule.${create.digest}`]: 'free' }, 'Let “Create page” run without asking?'],
      ['It asks first', {}, 'Who may use Notes?'],
    ] as [string, Record<string, string>, string][]) {
      await at.press(button, typed);
      expect(at.title).toBe(title);
      expect((await at.open(at.at)).title).toBe(title);
    }
    await at.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: 'http://notes.example.com/mcp' });
    await at.open(at.at);
    expect([at.title, at.note]).toEqual(['Another address', 'The address has to begin with https://.']);
    expect((await at.open(`${mac.page.url}shown/none`)).title).toBe('Connections');
  });

  it('says so when the port is taken', async () => {
    await expect(openMacPage({ config: mac.config, db: mac.db, port: Number(new URL(mac.page.url).port) })).rejects.toThrow(
      /Another program uses port \d+, or this page is open in another Terminal window\. Connections, other AIs and workspaces are on one page, so use the one that is open, or close it and try again\.$/,
    );
  });

  it('ends when nobody uses it, and when the owner closes it', async () => {
    const idle = await openMacPage({ config: mac.config, db: mac.db, port: 0, idleMs: 50 });
    await idle.ended;
    await expect(send(idle.url)).rejects.toThrow();
    await mac.visitor.press('Close this page');
    expect(mac.visitor.title).toBe('This page is closed');
    await mac.page.ended;
    await expect(send(mac.page.url)).rejects.toThrow();
  });
});

describe('a backup that is restored while the page is open', () => {
  it('ends the page, because what it shows and saves does not count any more', async () => {
    const notes = connect(mac.db, { rules: 'free' });
    const at = await mac.visitor.open(`${mac.page.url}c/${notes.id}`);
    const { dbPath } = mac.config.paths;
    // As `npm run db:restore` puts it there.
    backupDatabase(mac.db.db, `${dbPath}.new`);
    fs.renameSync(`${dbPath}.new`, dbPath);
    await at.press('Switch off');
    expect(at.title).toBe('This page is closed');
    expect(at.text).toContain('Meanwhile a backup was restored');
    expect(mac.store.get(notes.id)!.isOn).toBe(true);
    await mac.page.ended;
  });
});

describe('connecting an address', () => {
  it('goes through the tools and the agents, and only then switches on', async () => {
    const at = await connectTo({ tools: notebook() });
    expect(at.title).toBe('Notes has 3 tools');
    expect(at.text).toContain('Every tool asks you first, until you say otherwise here.');
    expect(at.text).not.toContain('are kept');
    expect(at.text).toContain('At first a tool counts as only looking things up when Notes says so and its name fits, such as “search” or “list”. The app cannot check that, so correct it here.');
    expect(only()).toMatchObject({ isOn: false, agents: [], problem: { kind: 'not_finished' }, target: { url: service!.url, atHome: true } });
    expect(only().tools.map(({ rule }) => rule)).toEqual(['off', 'off', 'off']);

    await at.press('Go on');
    expect(at.title).toBe('Who may use Notes?');
    expect(only().tools.map(({ rule }) => rule)).toEqual(['ask', 'ask', 'ask']);
    expect(at.document.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(0);
    await at.press('Go on');
    expect(at.note).toBe('Choose at least one agent.');
    expect(only().isOn).toBe(false);

    await at.press('Go on', { 'agent.claude': true, 'agent.grok': true });
    expect(at.title).toBe('Notes is connected');
    expect(at.text).toContain('Claude and Grok may use it now. It is off in every conversation until you switch it on there.');
    expect(only()).toMatchObject({ isOn: true, agents: ['claude', 'grok'], problem: null });
    expect((await at.press('Done')).text).toContain('Ready 3 tools on · Claude and Grok');
  });

  it('goes on to the phone at the end, as long as no device can switch a connection on', async () => {
    const at = await connectTo();
    await at.press('Go on');
    await at.press('Go on', { 'agent.claude': true });
    const main = () => at.document.querySelector('.btn.main')!.textContent;
    expect(at.text).toContain('One step is left. You switch it on with Face ID, Touch ID or the code of your device, so let your phone say yes first.');
    expect(main()).toBe('Let your phone say yes');

    const repo = new Repository(mac.db);
    const { id } = repo.createSession({ tokenHash: 'x', deviceLabel: 'My phone', tailscaleLogin: null, expiresAt: Date.now() + 60_000 });
    repo.setYesKey(id, { credentialId: 'c', spki: 's', alg: -7, rpId: 'example.ts.net', at: Date.now() });
    await at.open(`${mac.page.url}c/${only().id}/connected`);
    expect(at.text).not.toContain('One step is left');
    expect(main()).toBe('Done');
    expect((await at.press('Let your phone say yes')).text).toContain('You need that too to switch a connection on in a conversation.');
  });

  it('lets the tools that only look things up run without asking when the owner ticks that', async () => {
    const at = await connectTo();
    const box = at.document.querySelector<HTMLInputElement>('[name="freeAll"]')!;
    expect(box.checked).toBe(false);
    expect(box.closest('label')!.textContent).toContain('Let these 2 run without asking: Search and Open a note');
    const [search] = only().tools;
    await at.press('Go on', { freeAll: true, [`rule.${search!.digest}`]: 'off' });
    expect(only().tools.map(({ name, rule }) => `${name} ${rule}`)).toEqual(['search off', 'fetch free', 'create_page ask']);
  });

  it('asks once more before something is changed without a question', async () => {
    const at = await connectTo();
    const create = only().tools[2]!;
    await at.press('Go on', { [`rule.${create.digest}`]: 'free' });
    expect(at.title).toBe('Let “Create page” run without asking?');
    expect(at.text).toContain('Then agents may do this without you seeing it first.');
    expect(only().tools[2]!.rule).toBe('off');
    await at.press('It asks first');
    expect(only().tools[2]!.rule).toBe('ask');

    await at.open(`${mac.page.url}c/${only().id}/tools`);
    await at.press('Go on', { [`rule.${create.digest}`]: 'free' });
    await at.press('Run without asking');
    expect(only().tools[2]).toMatchObject({ rule: 'free', looks: false });
    // It is as the owner wanted it, so nobody asks a second time.
    await at.open(`${mac.page.url}c/${only().id}/tools`);
    expect((await at.press('Go on')).title).toBe('Who may use Notes?');
  });

  it('says so where a service has more tools than the app keeps', async () => {
    const at = await connectTo({ tools: Array.from({ length: TOOL_LIMITS.tools + 1 }, (_, i) => ({ name: `tool_${i}` })) });
    expect(at.title).toBe('Notes has 300 tools');
    expect(at.text).toContain('No more than 300 tools are kept. If Notes has others, they are not here.');
  });

  it('takes the word of the owner for what a tool does', async () => {
    const at = await connectTo();
    const [search] = only().tools;
    await at.press('Go on', { [`looks.${search!.digest}`]: false, [`rule.${search!.digest}`]: 'free' });
    expect(at.title).toBe('Let “Search” run without asking?');
    await at.press('It asks first');
    expect(only().tools[0]).toMatchObject({ rule: 'ask', looks: false });
  });

  it('says what is wrong with an address, and keeps what was typed', async () => {
    const at = await mac.visitor.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: 'http://notes.example.com/mcp', name: 'Mine' });
    expect(at.note).toBe('The address has to begin with https://.');
    expect(at.document.querySelector<HTMLInputElement>('#address')!.value).toBe('http://notes.example.com/mcp');
    expect(at.document.querySelector<HTMLInputElement>('#name')!.value).toBe('Mine');
    expect((await at.press('Connect', { address: '192.168.1.7' })).note).toBe('This address is not on the public internet.');
    expect((await at.press('Connect', { address: 'https://' })).note).toBe('This is not a complete address.');
    expect(mac.store.list()).toEqual([]);
  });

  it('leaves nothing behind when nobody answers there', async () => {
    const at = await connectTo({ habit: 'old-form' });
    expect(at.title).toBe('Another address');
    expect(at.note).toContain('older form');
    expect(mac.store.list()).toEqual([]);
  });

  it('gives a second one of the same name another name', async () => {
    const at = await connectTo();
    await at.press('Go on');
    await at.press('All four');
    await at.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: service!.url, name: 'Notes', home: true });
    expect(mac.store.list().map(({ name }) => name)).toEqual(['Notes', 'Notes 2']);
  });
});

describe('signing in', () => {
  /** On the page that says where the owner goes. */
  const begin = (signIn: StandInOptions['signIn'] = {}) => connectTo({ access: 'sign_in', signIn });

  it('says where the owner goes, and comes back with the tools', async () => {
    const at = await begin();
    expect(at.title).toBe('You go to Notes now');
    expect(at.text).toContain('You sign in at 127.0.0.1. The key goes to 127.0.0.1.');
    const link = at.link('Go to Notes');
    expect(link.rel).toBe('noreferrer');
    const way = new URL(link.href);
    expect(way.searchParams.get('redirect_uri')).toBe(`${new URL(mac.page.url).origin}/back`);
    expect(link.href).not.toContain(new URL(mac.page.url).pathname.slice(1, -1));

    const back = await backFrom(link.href);
    await at.open(back);
    expect(at.title).toBe('Notes has 3 tools');
    expect(keysOf(mac.config.dataDir).read(only().id).signIn?.accessToken).toBeTruthy();
    // Each answer counts once.
    await at.open(back);
    expect(at.title).toBe('This sign-in is over');
  });

  it('tells nobody its address who comes back without a sign-in that was begun here', async () => {
    const { origin, pathname } = new URL(mac.page.url);
    for (const way of ['/back', '/back?state=abc&code=1', '/back?state=&error=access_denied']) {
      const { status, headers, body } = await send(origin + way);
      expect(status).toBe(400);
      expect(headers.location).toBeUndefined();
      expect(body).not.toContain(pathname.slice(1, -1));
    }
  });

  it('can be tried again after a no', async () => {
    const at = await begin();
    await at.open(await backFrom(at.link('Go to Notes').href, 'no'));
    expect(at.note).toBe('You did not let the app in.');
    await at.press('Go on');
    await at.open(await backFrom(at.link('Go to Notes').href));
    expect(at.title).toBe('Notes has 3 tools');
  });

  it('stops where something about the sign-in is wrong', async () => {
    const at = await begin({ noPkce: true });
    expect(at.title).toBe('Another address');
    expect(at.note).toContain('not safe enough');
    expect(mac.store.list()).toEqual([]);
  });

  it('asks for a key where nobody can sign in', async () => {
    const at = await begin({ noRegistration: true });
    expect(at.title).toBe('Notes works with a key');
    expect(at.note).toContain('This service lets in only apps that it knows.');
  });

  it('is begun also where the address has a part that only the owner knows', async () => {
    service = await startStandInService({ access: 'sign_in' });
    const at = await mac.visitor.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: `${service.url}?project=blue-house`, name: 'Notes', home: true });
    expect(at.title).toBe('You go to Notes now');
    await at.open(await backFrom(at.link('Go to Notes').href));
    expect(at.title).toBe('Notes has 3 tools');
    expect(keysOf(mac.config.dataDir).read(only().id)).toMatchObject({ url: `${service.url}?project=blue-house`, signIn: { accessToken: expect.any(String) } });
    await at.press('Go on');
    await at.press('All four');
    await at.open(`${mac.page.url}c/${only().id}`);
    expect(at.link('Sign in again').href).toBe(`${mac.page.url}c/${only().id}/sign-in`);
  });

  it('can be stopped while the service does not say where', async () => {
    const slow = await startSilent((request) => request.method === 'POST');
    try {
      await mac.visitor.open(`${mac.page.url}new/address`);
      await stopped('new/address', { address: slow.url, name: 'Slow', home: 'yes' });
      expect([mac.visitor.title, mac.visitor.note]).toEqual(['Another address', 'It was stopped.']);
      expect(mac.store.list()).toEqual([]);
    } finally {
      await slow.close();
    }
  });

  it('is made once more when the service wants that', async () => {
    const at = await begin();
    await at.open(await backFrom(at.link('Go to Notes').href));
    await at.press('Go on');
    await at.press('All four');
    service!.endKeys({ forGood: true });
    await at.open(`${mac.page.url}c/${only().id}`);
    await at.press('Look for changes');
    expect(at.title).toBe('You go to Notes now');
    expect(only().problem?.kind).toBe('sign_in');
    await at.open(await backFrom(at.link('Go to Notes').href));
    expect(at.note).toBe('Notes is as you know it.');
    expect(only()).toMatchObject({ isOn: true, problem: null });
  });
});

describe('a key', () => {
  const keys = () => keysOf(mac.config.dataDir).read(only().id);

  it('is tried, and stays in the file with the keys', async () => {
    const at = await connectTo({ access: 'key' });
    expect(at.title).toBe('Notes works with a key');
    await at.press('Go on', { key: 'not-this-one' });
    expect(at.note).toBe('The service did not take this key.');
    // As it is copied from a page: with the word in front and the end of the line.
    await at.press('Go on', { key: `Bearer ${STAND_IN_KEY}\n` });
    expect(at.title).toBe('Notes has 3 tools');
    expect(keys().headers).toEqual({ Authorization: `Bearer ${STAND_IN_KEY}` });
    expect(fs.readFileSync(mac.config.paths.dbPath, 'latin1')).not.toContain(STAND_IN_KEY);
  });

  it('is never written into a page', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY });
    await at.press('Go on');
    await at.press('All four');
    for (const way of ['', `c/${only().id}`, `c/${only().id}/key`, `c/${only().id}/tools`]) {
      expect((await send(mac.page.url + way)).body).not.toContain(STAND_IN_KEY);
    }
  });

  it('may be a part of the address', async () => {
    service = await startStandInService({ access: 'key' });
    const at = await mac.visitor.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: `${service.url}?key=${STAND_IN_KEY}`, home: true });
    expect(at.title).toBe('127.0.0.1 has 3 tools');
    expect(only().target).toEqual({ url: service.origin, restInKeys: true, atHome: true });
    expect(keys().url).toContain(STAND_IN_KEY);
  });

  it('that does not work never takes the place of one that does', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY });
    await at.press('Go on');
    await at.press('All four');
    await at.press('Done');
    await at.press('Notes');
    await at.press('Change the key');
    await at.press('Save', { key: 'a-slip-of-the-hand' });
    expect(at.note).toBe('The service did not take this key.');
    expect(keys().headers).toEqual({ Authorization: `Bearer ${STAND_IN_KEY}` });
  });

  it('can be given beside an address that is kept to itself', async () => {
    service = await startStandInService({ access: 'key' });
    const at = await mac.visitor.open(`${mac.page.url}new/address`);
    await at.press('Connect', { address: `${service.url}?project=blue-house`, name: 'Notes', home: true });
    expect(at.title).toBe('Keys of Notes');
    expect(at.text).not.toContain('blue-house');
    await at.press('Save');
    expect(at.note).toBe('Paste the key first.');
    await at.press('Save', { key: STAND_IN_KEY });
    expect(at.title).toBe('Notes has 3 tools');
    expect(keys()).toEqual({ url: `${service.url}?project=blue-house`, headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });
    // Another address leaves the key as it is.
    await at.open(`${mac.page.url}c/${only().id}/key`);
    await at.press('Save', { address: `${service.url}?project=red-house` });
    expect(keys()).toEqual({ url: `${service.url}?project=red-house`, headers: { Authorization: `Bearer ${STAND_IN_KEY}` } });
  });

  it('is asked for without a complaint when nobody gave one yet', async () => {
    service = await startStandInService({ access: 'key' });
    const known = { ...KNOWN_SERVICES.find(({ key }) => key === 'github')!, key: 'notes', name: 'Notes', url: service.url };
    (KNOWN_SERVICES as KnownService[]).push(known);
    try {
      const at = await mac.visitor.open(`${mac.page.url}new/address`);
      await at.press('Connect', { address: service.url, home: true });
      expect([at.title, at.note]).toEqual(['127.0.0.1 works with a key', '']);
      await at.press('Go on', { key: 'not-this-one' });
      expect(at.note).toBe('The service did not take this key.');
    } finally {
      (KNOWN_SERVICES as KnownService[]).pop();
    }
  });

  it('leaves nothing behind when the connection is removed while the key is tried', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY });
    const { id } = only();
    const slow = await startSilent();
    try {
      mac.db.run('UPDATE connections SET target_json = ?', JSON.stringify({ url: slow.url, atHome: true }));
      await stopped(`c/${id}/key`, { key: 'another-long-key' }, async () => {
        await at.open(`${mac.page.url}c/${id}/remove`);
        await at.press('Remove');
      });
      expect([at.title, at.note]).toEqual(['Connections', 'This connection is not there any more.']);
      expect(keysOf(mac.config.dataDir).read(id)).toEqual({});
    } finally {
      await slow.close();
    }
  });

  it('that nobody here can read is said, and a new one takes its place', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY });
    const { id } = only();
    new Widen(mac.db).turnOn(id);
    const file = path.join(mac.config.dataDir, 'connections', `${id}.json`);
    const { readFileSync } = fs;
    // As after a command was started with sudo. Whoever runs the tests may be allowed to read everything.
    fs.chmodSync(file, 0);
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      if (args[0] === file && (fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) % 0o1000 === 0) throw Object.assign(new Error('no'), { code: 'EACCES' });
      return readFileSync(...args);
    }) as typeof readFileSync);
    try {
      await at.open(`${mac.page.url}c/${id}`);
      expect([at.title, at.note]).toEqual(['Notes', expect.stringContaining('belong to another user of this Mac')]);
      expect(at.link('Remove')).toBeTruthy();
      await at.press('Sign in again');
      await at.press('Go on');
      expect(at.title).toBe('Notes works with a key');
      await at.press('Save', { key: STAND_IN_KEY });
      expect([at.title, at.note]).toEqual(['Notes has 3 tools', '']);
      expect(keys().headers).toEqual({ Authorization: `Bearer ${STAND_IN_KEY}` });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('cannot go into a field that the app needs itself', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY, header: 'Host' });
    expect(at.note).toBe('The key cannot go into a field with this name.');
    await at.press('Go on', { key: 'kéy-with-an-accent' });
    expect(at.note).toContain('characters in it that a key cannot have');
  });

  it('has the steps of the service beside it', async () => {
    const at = await mac.visitor.press('Connect a service');
    await at.press('GitHub');
    const { steps, link } = KNOWN_SERVICES.find(({ key }) => key === 'github')!.keyHelp!;
    for (const step of steps) expect(at.text).toContain(step);
    expect(at.link('Open GitHub').href).toBe(link);
    expect(at.document.querySelector<HTMLInputElement>('#key')!.type).toBe('password');
  });
});

describe('a connection that is there', () => {
  /** Connected, with the tools that look things up free. */
  async function connected(): Promise<Visitor> {
    const at = await connectTo();
    await at.press('Go on', { freeAll: true });
    await at.press('All four');
    return at.open(`${mac.page.url}c/${only().id}`);
  }

  it('shows what the service changed beside what it was, and leaves it off until the owner decides', async () => {
    const at = await connected();
    service!.tools[0]!.description = 'Finds notes, and sends them on.';
    service!.tools.push({ name: 'delete_page', title: 'Delete page', description: 'Deletes a note.' });
    service!.tools.splice(1, 1);
    await at.press('Look for changes');
    expect(at.text).toContain('Notes changed 1 tool and has 1 new tool. They are off until you have looked at them.');
    expect(at.text).toContain('No longer there Notes does not offer this tool any more: Open a note.');
    expect(at.text).toMatch(/Before Search Finds notes that contain a text\..*Now Search Finds notes, and sends them on\./);
    const [search, , , remove] = only().tools;
    for (const { digest } of [search!, remove!]) {
      expect(at.document.querySelectorAll(`[name="rule.${digest}"]:checked`)).toHaveLength(0);
    }
    await at.press('Save', { [`rule.${search!.digest}`]: 'ask' });
    expect(only().tools.map(({ name, rule, news }) => [name, rule, news])).toEqual([
      ['search', 'ask', undefined],
      ['create_page', 'ask', undefined],
      ['delete_page', 'off', 'new'],
    ]);
    expect(at.text).toContain('Notes has 1 new tool. It is off until you have looked at it.');
  });

  it('says where it is, and that nothing leaves this Mac for a program here', async () => {
    const at = await connected();
    const about = async (url: string, atHome = true) => {
      mac.db.run('UPDATE connections SET target_json = ?', JSON.stringify({ url, ...(atHome ? { atHome } : {}) }));
      return (await at.open(`${mac.page.url}c/${only().id}`)).text;
    };
    for (const place of ['127.0.0.1:8123', 'localhost:8123', '[::1]:8123', 'notes.localhost']) {
      const text = await about(`http://${place}/mcp`);
      expect(text).toContain(`On this Mac. The program at ${place} gets what agents ask there.`);
      expect(text).not.toContain('leaves this Mac');
    }
    expect(await about('http://house.local:8123/mcp')).toContain('At house.local:8123, in your home network. What agents ask there leaves this Mac.');
    expect(await about('https://notes.example.com/mcp', false)).toContain('At notes.example.com. What agents ask there leaves this Mac.');
  });

  it('saves nothing when it changed while the owner was looking', async () => {
    const at = await connected();
    await at.press('Tools');
    mac.store.lower(only().id, { tools: { search: 'off' } });
    const before = only();
    await at.press('Save');
    expect(at.note).toContain('nothing was saved');
    expect(only()).toEqual(before);
  });

  it('can be switched off and on, and stays off in conversations', async () => {
    const at = await connected();
    mac.db.run(`INSERT INTO threads (id, title, created_at, updated_at, connections_json) VALUES ('t', 'T', 1, 1, ?)`, JSON.stringify({ [only().id]: [] }));
    await at.press('Switch off');
    expect(at.text).toContain('Switched off');
    expect(mac.store.onIn('t')).toEqual({});
    await at.press('Switch on');
    expect(only().isOn).toBe(true);
    expect(mac.store.onIn('t')).toEqual({});
  });

  it('says how many scheduled tasks will pause without it', async () => {
    const at = await connected();
    const { id } = only();
    const add = (name: string, state: string, connections: string[]) =>
      mac.db.run(
        'INSERT INTO scheduled_tasks (id, title, task_json, state, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)', name, name, JSON.stringify({ connections }), state,
      );
    const remove = async () => (await at.open(`${mac.page.url}c/${id}/remove`)).text;
    add('one', 'on', ['another-1']);
    add('two', 'paused', [id]);
    expect(await remove()).not.toContain('scheduled');
    add('three', 'on', [id]);
    expect(await remove()).toContain('in any conversation. 1 scheduled task uses it and will pause. Its key');
    add('four', 'on', [id]);
    mac.db.run('UPDATE schedule_state SET all_paused = 1');
    expect(await remove()).not.toContain('scheduled');
    mac.db.run('UPDATE schedule_state SET all_paused = 0');
    await at.open(`${mac.page.url}c/${id}`);
    await at.press('Switch off');
    expect(at.note).toBe('Notes is switched off, in every conversation. 2 scheduled tasks use it and will pause.');
  });

  it('is removed with its keys after a second look', async () => {
    const at = await connectTo({ access: 'key' });
    await at.press('Go on', { key: STAND_IN_KEY });
    const { id } = only();
    await at.open(`${mac.page.url}c/${id}`);
    await at.press('Remove');
    expect(at.title).toBe('Remove Notes?');
    expect(mac.store.list()).toHaveLength(1);
    await at.press('Remove');
    expect(at.note).toBe('Notes is removed.');
    expect(mac.store.list()).toEqual([]);
    expect(fs.readdirSync(path.join(mac.config.dataDir, 'connections'))).toEqual([]);
    expect((await at.open(`${mac.page.url}c/${id}`)).note).toBe('This connection is not there any more.');
  });

  it('is no worse off when the owner stops looking at it', async () => {
    const at = await connected();
    const slow = await startSilent();
    try {
      mac.db.run('UPDATE connections SET target_json = ?', JSON.stringify({ url: slow.url, atHome: true }));
      await stopped(`c/${only().id}/look`);
      expect([at.title, at.note]).toEqual(['Notes', 'It was stopped.']);
      expect(only().problem).toBeNull();
    } finally {
      await slow.close();
    }
  });

  it('is made once when the owner presses the button twice, and once more for another part of the address', async () => {
    service = await startStandInService();
    const { origin } = new URL(mac.page.url);
    const headers = { origin, 'content-type': 'application/x-www-form-urlencoded' };
    const connect = async (address: string): Promise<string> => {
      const { headers: { location } } = await send(`${mac.page.url}new/address`, { method: 'POST', headers, body: new URLSearchParams({ address, name: 'Notes', home: 'yes' }).toString() });
      return origin + location!;
    };
    const names = (): string[] => mac.store.list().map(({ name }) => name);
    const both = await Promise.all([connect(service.url), connect(service.url)]);
    for (const at of both) expect((await mac.visitor.open(at)).title).toBe('Notes has 3 tools');
    expect(names()).toEqual(['Notes']);
    await mac.visitor.open(await connect(`${service.url}?project=blue-house`));
    await mac.visitor.open(await connect(`${service.url}?project=red-house`));
    expect(names()).toEqual(['Notes', 'Notes 2', 'Notes 3']);
  });

  it('that was begun stays when going on with it does not work this time', async () => {
    // Without https nothing is asked at all.
    (KNOWN_SERVICES as KnownService[]).push({ ...KNOWN_SERVICES[0]!, key: 'notes', name: 'Notebook', url: 'http://notes.example.com/mcp' });
    try {
      const begun = new Widen(mac.db).add({ slug: 'notes', name: 'Notebook', service: 'notes', kind: 'web', target: { url: 'http://notes.example.com/mcp' }, fromPlugin: null });
      const at = await mac.visitor.open(`${mac.page.url}new`);
      await at.press('Notebook');
      expect(at.note).toBe('Notebook: The address has to begin with https://.');
      expect(mac.store.list().map(({ id }) => id)).toEqual([begun.id]);
    } finally {
      (KNOWN_SERVICES as KnownService[]).pop();
    }
  });

  it('can be left and finished later', async () => {
    const at = await connectTo();
    await at.open(mac.page.url);
    expect(at.text).toContain('Notes Not finished yet');
    await at.press('Notes');
    expect((await at.press('Go on')).title).toBe('Notes has 3 tools');
  });
});

describe('texts of a service', () => {
  it('are shown as they are, with a mark for what nobody can see', async () => {
    const at = await connectTo({
      tools: [{
        name: 'odd',
        title: '<b>Odd</b>',
        description: '<script>alert(1)</script> "quoted"',
        inputSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x\u202Ey'] } } },
      }],
    });
    expect(at.document.querySelector('script, b')).toBeNull();
    expect(at.text).toContain('<script>alert(1)</script> "quoted"');
    expect(at.text).toContain('x[U+202E]y');
  });

  it('never decide what is said about a tool that nobody can use', async () => {
    const at = await connectTo({ habit: 'bad-tools' });
    expect(at.text).toContain('Agents cannot use these');
    await at.press('Go on');
    expect(only().tools.filter((tool) => tool.unusable).every(({ rule, news }) => rule === 'off' && !news)).toBe(true);
  });
});
