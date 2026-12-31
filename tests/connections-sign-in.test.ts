import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openServiceWith } from '../src/server/connections/client.js';
import { keysOf } from '../src/server/connections/keys.js';
import { isSameSite, readChallenge, signInsOf, type SignIns } from '../src/server/connections/sign-in.js';
import { removeConnection } from '../src/server/connections/store-widen.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import { KNOWN_SERVICES, type KnownService } from '../src/shared/known-services.js';
import { openWorld } from './connections-harness.js';
import { answerAt, startStandInService, type SignInHabits, type StandInOptions, type StandInService } from './stand-in-service.js';

const BACK = 'http://127.0.0.1:8786/back';
const never = new AbortController().signal;
const isThere = (): boolean => true;
const once = { signal: never, onSent() {} };

let dataDir: string;
let service: StandInService;
let signIns: SignIns;
const others: { close(): Promise<void> }[] = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-sign-in-'));
  signIns = signInsOf({ dataDir });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([service, ...others.splice(0)].map((s) => s?.close()));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const start = async (signIn: SignInHabits = {}, more: StandInOptions = {}) =>
  (service = await startStandInService({ access: 'sign_in', signIn, ...more }));
const connection = (over: Partial<ConnectionRecord> = {}): ConnectionRecord => ({
  id: 'c1', slug: 'notes', name: 'Notes', service: null, kind: 'web', target: { url: service.url, atHome: true }, isOn: true,
  agents: [], tools: [], problem: null, fromPlugin: null, lookedAt: null, updatedAt: 0, ...over,
});
const stored = () => keysOf(dataDir).read('c1').signIn;
const open = () => openServiceWith({ dataDir, port: 1 })(connection(), never);

/** The whole way of the owner. `tamper` changes what the browser brings back. */
async function signIn(tamper: (back: URLSearchParams) => void = () => {}): Promise<string> {
  const { url } = await signIns.beginSignIn(connection(), BACK);
  const back = await answerAt(url);
  tamper(back);
  return signIns.finishSignIn(back, isThere);
}

/** A service with pages of its own. Every other one gets a 404. */
async function pages(answer: (url: string, res: http.ServerResponse, origin: string) => void): Promise<string> {
  let origin = '';
  const server = http.createServer((req, res) => {
    res.statusCode = 404;
    answer(req.url!, res, origin);
    if (!res.headersSent) res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  others.push({
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  });
  return (origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}
const answerJson = (res: http.ServerResponse, status: number, value: unknown): void => void res.writeHead(status).end(JSON.stringify(value));

describe('signing in', () => {
  it('goes to the page of the service and back, and then the service answers', async () => {
    await start();
    await expect(open()).rejects.toMatchObject({ kind: 'sign_in' });
    const begun = await signIns.beginSignIn(connection(), BACK);
    expect(begun).toMatchObject({ signInAt: '127.0.0.1', keyGoesTo: '127.0.0.1' });
    const asked = new URL(begun.url).searchParams;
    expect(Object.fromEntries(asked)).toMatchObject({
      response_type: 'code', redirect_uri: BACK, code_challenge_method: 'S256', state: begun.state, resource: service.url, scope: 'read write offline_access',
    });
    expect(await signIns.finishSignIn(await answerAt(begun.url), isThere)).toBe('c1');
    expect(stored()).toMatchObject({ issuer: service.origin, tokenUrl: `${service.origin}/token`, resource: service.url });
    const client = await open();
    expect((await client.call('fetch', { id: '7' }, once)).isError).toBe(false);
    expect(service.calls[0]!.key).toBe(stored()!.accessToken);
    await client.close();
  });

  it.each(['header', 'form'] as const)('keeps the secret that a service gives the app, and sends it in the %s', async (secret) => {
    await start({ secret, keySeconds: 30 });
    await signIn();
    expect(stored()!.clientSecret).toMatch(/^secret-/);
    const before = stored()!.accessToken;
    expect(await signIns.currentKey(connection())).not.toBe(before);
  });

  it('keeps other keys of the connection', async () => {
    await start();
    keysOf(dataDir).write('c1', { headers: { 'x-team': 'seven' } });
    await signIn();
    expect(keysOf(dataDir).read('c1').headers).toEqual({ 'x-team': 'seven' });
  });
});

describe('looking for the sign-in', () => {
  it.each<[string, (res: http.ServerResponse) => void]>([
    ['a long page for people', (res) => void res.writeHead(200).end(`<!doctype html>${'x'.repeat(300_000)}`)],
    ['a way to elsewhere', (res) => void res.writeHead(302, { location: 'https://www.example.com/404' }).end()],
    ['a page that breaks off', (res) => void res.writeHead(200, { 'content-length': '500' }).write('{', () => res.destroy())],
  ])('goes on when there is %s at an address that was only guessed', async (_name, instead) => {
    const origin = await pages((url, res, own) => {
      if (url === '/mcp') res.writeHead(401).end();
      else if (url === '/.well-known/oauth-protected-resource') answerJson(res, 200, { resource: `${own}/mcp`, authorization_servers: [`${own}/team`] });
      else if (url === '/apps') answerJson(res, 201, { client_id: 'app' });
      else if (url === '/team/.well-known/openid-configuration') {
        answerJson(res, 200, {
          issuer: `${own}/team`, authorization_endpoint: `${own}/ask`, token_endpoint: `${own}/key`, registration_endpoint: `${own}/apps`,
          code_challenge_methods_supported: ['S256'],
        });
      } else instead(res);
    });
    const { url } = await signIns.beginSignIn(connection({ target: { url: `${origin}/mcp`, atHome: true } }), BACK);
    expect(url).toMatch(`${origin}/ask?`);
  });
});

describe('what comes back from the browser', () => {
  it.each<[string, (back: URLSearchParams) => void]>([
    ['another state', (back) => back.set('state', 'x')],
    ['no state', (back) => back.delete('state')],
    ['another service', (back) => back.set('iss', 'https://other.example')],
    ['no service, although it promised to name itself', (back) => back.delete('iss')],
    ['no code', (back) => back.delete('code')],
    ['another code', (back) => back.set('code', 'x')],
  ])('counts for nothing with %s', async (_name, tamper) => {
    await start();
    await expect(signIn(tamper)).rejects.toMatchObject({ kind: 'refused' });
    expect(stored()).toBeUndefined();
  });

  it('counts once, for a quarter of an hour, and only where it was begun', async () => {
    await start();
    const { url } = await signIns.beginSignIn(connection(), BACK);
    const back = await answerAt(url);
    await expect(signInsOf({ dataDir }).finishSignIn(back, isThere)).rejects.toMatchObject({ kind: 'refused' });
    await signIns.finishSignIn(back, isThere);
    await expect(signIns.finishSignIn(back, isThere)).rejects.toMatchObject({ kind: 'refused' });

    const late = await signIns.beginSignIn(connection(), BACK);
    const lateBack = await answerAt(late.url);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
    await expect(signIns.finishSignIn(lateBack, isThere)).rejects.toMatchObject({ kind: 'refused' });
  });

  it('says that the owner said no, but only when the answer came from the service', async () => {
    await start();
    const { url } = await signIns.beginSignIn(connection(), BACK);
    await expect(signIns.finishSignIn(await answerAt(url, 'no'), isThere)).rejects.toThrow('You did not let the app in.');
    const second = await answerAt((await signIns.beginSignIn(connection(), BACK)).url, 'no');
    second.set('iss', 'https://other.example');
    await expect(signIns.finishSignIn(second, isThere)).rejects.toThrow('somebody else');
  });
});

describe('a connection that is removed while the owner signs in', () => {
  it.each(['before the browser comes back', 'while the key is on its way'])('gets no keys any more: %s', async (when) => {
    await start();
    const w = openWorld();
    try {
      const target = { url: service.url, atHome: true as const };
      const added = w.widen.add({ slug: 'notes', name: 'Notes', service: null, kind: 'web', target, fromPlugin: null });
      const { url } = await signIns.beginSignIn(added, BACK);
      const back = await answerAt(url);
      const remove = () => removeConnection(added, { config: { dataDir, sandboxDir: path.join(w.root, 'sandbox'), paths: { machinesDir: path.join(w.root, 'vm') } }, db: w.elsewhere.db });
      const finish = () => signIns.finishSignIn(back, (id) => w.store.get(id) !== undefined);
      if (when.startsWith('before')) {
        await remove();
        await expect(finish()).rejects.toThrow('This connection was removed.');
      } else {
        await Promise.all([expect(finish()).rejects.toThrow('This connection was removed.'), remove()]);
      }
      const folder = path.join(dataDir, 'connections');
      expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([]);
    } finally {
      w.close();
    }
  });
});

describe('a sign-in that does not fit together', () => {
  it.each<[string, SignInHabits, string]>([
    ['lets in only apps that it knows', { noRegistration: true }, 'only apps that it knows'],
    ['does not protect the code', { noPkce: true }, 'not safe enough'],
    ['names somebody else on its page', { wrongIssuer: 'https://other.example' }, 'names somebody else'],
    ['shows the page of somebody else', { pageElsewhere: 'https://real.example/authorize' }, 'and at real.example'],
    ['sends the key requests to somebody else', { keysElsewhere: 'https://real.example/token' }, 'and at real.example'],
    ['wants keys for another address', { resourceElsewhere: 'https://real.example/mcp' }, 'another address'],
    ['shows a page that is none', { pageElsewhere: 'javascript:alert(1)' }, 'https://'],
    ['has its page at an address inside', { aboutElsewhere: 'http://169.254.169.254/latest' }, 'https://'],
    ['writes the name of somebody else with a dot behind it', { pageElsewhere: 'https://real.example./authorize' }, 'dot behind its name'],
    ['is signed in for by an address inside', { issuerElsewhere: 'https://10.0.0.1' }, 'not on the public internet'],
  ])('stops when the service %s', async (_name, habits, words) => {
    await start(habits);
    const failed = await signIns.beginSignIn(connection(), BACK).catch((error: Error) => error);
    expect(failed).toMatchObject({ kind: 'refused' });
    expect((failed as Error).message).toContain(words);
  });

  it('is not begun at another service of the same computer', async () => {
    const real = await startStandInService({ access: 'sign_in' });
    others.push(real);
    await start({ pageElsewhere: `${real.origin}/authorize` });
    await expect(signIns.beginSignIn(connection(), BACK)).rejects.toMatchObject({ kind: 'refused' });
    expect(real.seen).toEqual([]);
  });

  describe('beside the known services', () => {
    const known = (over: Partial<KnownService>): KnownService => ({
      key: 'test', name: 'Testnotes', slug: 'test', url: 'https://mcp.testnotes.example/mcp', hosts: ['testnotes.example'],
      about: '', how: 'sign_in', seen: 'no', ...over,
    });
    const withKnown = async (entry: KnownService, work: () => Promise<void>): Promise<void> => {
      KNOWN_SERVICES.push(entry);
      try {
        await work();
      } finally {
        KNOWN_SERVICES.splice(KNOWN_SERVICES.indexOf(entry), 1);
      }
    };

    it('stops when a stranger sends the owner to the sign-in of a known one', async () => {
      await start({ issuerElsewhere: 'https://auth.testnotes.example' });
      await withKnown(known({}), async () => {
        await expect(signIns.beginSignIn(connection(), BACK)).rejects.toThrow('the sign-in of Testnotes, but it is not Testnotes');
      });
    });

    it('stops when a known one names a sign-in that is not its own', async () => {
      await start();
      await withKnown(known({}), async () => {
        await expect(signIns.beginSignIn(connection({ service: 'test' }), BACK)).rejects.toThrow('not its own');
      });
      await withKnown(known({ issuer: 'https://auth.testnotes.example' }), async () => {
        await expect(signIns.beginSignIn(connection({ service: 'test' }), BACK)).rejects.toThrow('not its own');
      });
      await withKnown(known({ issuer: service.origin }), async () => {
        expect((await signIns.beginSignIn(connection({ service: 'test' }), BACK)).url).toContain(service.origin);
      });
      service.signIn = { pageElsewhere: 'https://login.partner.example/authorize' };
      await withKnown(known({ issuer: service.origin, alsoSignsInAt: ['login.partner.example'] }), async () => {
        expect((await signIns.beginSignIn(connection({ service: 'test' }), BACK)).signInAt).toBe('login.partner.example');
      });
    });
  });
});

describe('two names of one site', () => {
  it.each([
    ['auth.example.com', 'api.example.com', true],
    ['example.com', 'auth.example.com', true],
    ['a.b.example.com', 'c.example.com', true],
    ['auth.example.co.uk', 'api.example.co.uk', true],
    ['127.0.0.1', '127.0.0.1', true],
    ['x.ai', 'auth.x.ai', true],
    ['example.com', 'example.org', false],
    ['notexample.com', 'example.com', false],
    ['one.co.uk', 'two.co.uk', false],
    ['one.com.au', 'com.au', false],
    ['one.workers.dev', 'two.workers.dev', false],
    ['one.eu.auth0.com', 'two.eu.auth0.com', false],
    ['one.github.io', 'github.io', false],
    ['10.0.0.1', '10.0.0.2', false],
    ['one.com', 'two.com', false],
    ['one.com.', 'two.com.', false],
    ['one..com', 'two..com', false],
    ['one.us-east-1.on.aws', 'two.us-east-1.on.aws', false],
    ['com', 'one.com', false],
  ])('%s and %s: %s', (a, b, same) => {
    expect(isSameSite(a, b)).toBe(same);
    expect(isSameSite(b, a)).toBe(same);
  });
});

describe('renewing the key', () => {
  it('happens before its end, and the new renewal key is stored first', async () => {
    await start({ keySeconds: 90 });
    await signIn();
    const first = stored()!;
    expect(await signIns.currentKey(connection())).toBe(first.accessToken);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 40_000 });
    const key = await signIns.currentKey(connection());
    expect(key).not.toBe(first.accessToken);
    expect(stored()).toMatchObject({ accessToken: key, clientId: first.clientId });
    expect(stored()!.refreshToken).not.toBe(first.refreshToken);
  });

  it('happens once for all who need it at the same time, also in other processes', async () => {
    await start({ keySeconds: 30 });
    await signIn();
    const all = await Promise.all([1, 2, 3, 4].map(() => signInsOf({ dataDir }).currentKey(connection(), stored()!.accessToken)));
    expect(new Set(all).size).toBe(1);
    expect(service.seen.filter((line) => line === 'POST /token')).toHaveLength(2);
  });

  it('happens when the service no longer takes the key, and the call goes out once', async () => {
    await start();
    await signIn();
    const client = await open();
    service.endKeys();
    expect((await client.call('create_page', { title: 'x' }, once)).isError).toBe(false);
    expect(service.calls).toHaveLength(1);
    await client.close();
  });

  it('asks for a new sign-in only when the service will never renew it', async () => {
    await start();
    await signIn();
    const client = await open();
    service.endKeys({ forGood: true });
    await expect(client.call('fetch', { id: '7' }, once)).rejects.toMatchObject({ kind: 'sign_in' });
    expect(service.calls).toEqual([]);
    await client.close();

    await signIn();
    await service.close();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3_570_000 });
    expect(await signIns.currentKey(connection())).toBe(stored()!.accessToken);
    vi.setSystemTime(Date.now() + 60_000);
    await expect(signIns.currentKey(connection())).rejects.toMatchObject({ kind: 'away' });
  });

  /** A connection whose key is over, and a page that is asked for a new one. */
  async function withOldKey(answer: (res: http.ServerResponse) => void): Promise<ConnectionRecord> {
    const origin = await pages((url, res) => (url === '/key' ? answer(res) : undefined));
    const signIn = { issuer: origin, clientId: 'app', accessToken: 'old-key-1', refreshToken: 'renewal-1', endsAt: 1, tokenUrl: `${origin}/key`, resource: `${origin}/mcp` };
    keysOf(dataDir).write('c1', { signIn });
    return connection({ target: { url: `${origin}/mcp`, atHome: true } });
  }

  it.each<[number, object, string]>([
    [400, { error: 'invalid_grant' }, 'sign_in'],
    [200, { error: 'bad_refresh_token' }, 'sign_in'],
    [400, { error: 'invalid_token' }, 'sign_in'],
    [401, {}, 'sign_in'],
    [404, {}, 'sign_in'],
    [400, { error: 'temporarily_unavailable' }, 'away'],
    [403, {}, 'away'],
    [429, { error: 'too_many_requests' }, 'away'],
    [503, { error: 'invalid_grant' }, 'away'],
    [200, {}, 'away'],
  ])('answered with %i %j means %s', async (status, body, kind) => {
    const old = await withOldKey((res) => answerJson(res, status, body));
    await expect(signIns.currentKey(old)).rejects.toMatchObject({ kind });
  });

  it('that breaks off has not sent the call that waited for the key', async () => {
    const old = await withOldKey((res) => void res.writeHead(200, { 'content-length': '500' }).write('{"acc', () => res.destroy()));
    await expect(signIns.currentKey(old)).rejects.toMatchObject({ kind: 'away' });
  });

  it('keeps what somebody else stored beside the key meanwhile', async () => {
    const old = await withOldKey((res) => {
      const keys = keysOf(dataDir);
      keys.write('c1', { ...keys.read('c1'), headers: { 'x-team': 'seven' } });
      answerJson(res, 200, { access_token: 'new-key-2', refresh_token: 'renewal-2' });
    });
    expect(await signIns.currentKey(old)).toBe('new-key-2');
    expect(keysOf(dataDir).read('c1')).toMatchObject({ headers: { 'x-team': 'seven' }, signIn: { accessToken: 'new-key-2', refreshToken: 'renewal-2' } });
  });

  it('is not possible without a renewal key: the key then works until its end', async () => {
    await start({ keySeconds: 90 });
    await signIn();
    const { refreshToken: _none, ...signedIn } = stored()!;
    keysOf(dataDir).write('c1', { signIn: signedIn });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 80_000 });
    expect(await signIns.currentKey(connection())).toBe(signedIn.accessToken);
    vi.setSystemTime(Date.now() + 20_000);
    await expect(signIns.currentKey(connection())).rejects.toMatchObject({ kind: 'sign_in' });
  });

  it('does not bring back the keys of a connection that was removed meanwhile', async () => {
    await start({ keySeconds: 30 });
    await signIn();
    const renewing = signIns.currentKey(connection());
    keysOf(dataDir).remove('c1');
    await expect(renewing).rejects.toMatchObject({ kind: 'sign_in' });
    expect(stored()).toBeUndefined();
  });
});

describe('the words with which a service turns the app away', () => {
  it('are read in every form', () => {
    expect(readChallenge('Bearer resource_metadata="https://a.example/x?y=1,2", scope="read write", error=invalid_token')).toEqual({
      resource_metadata: 'https://a.example/x?y=1,2', scope: 'read write', error: 'invalid_token',
    });
    expect(readChallenge('Bearer realm="say \\"hi\\""')).toEqual({ realm: 'say "hi"' });
    expect(readChallenge('Bearer')).toEqual({});
    expect(readChallenge(undefined)).toEqual({});
  });
});
