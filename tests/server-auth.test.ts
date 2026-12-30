import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type RunningServer } from '../src/server/index.js';
import {
  createPairingOffer,
  ensureCliToken,
  evaluateRequestAuth,
  PairingRateLimiter,
  sha256Hex,
  timingSafeStringEqual,
  type AuthDeps,
} from '../src/server/security/auth.js';

/**
 * One row per rule about who may use the app. Each row has to fail when its rule is taken out of
 * src/server/security or of the routes, so keep a row for a rule as long as the rule exists.
 */

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const HOST = 'mac.tailnet.ts.net';
const COOKIE = '__Host-ai_collab_session';
const DAY = 24 * 60 * 60 * 1000;

let root = '';
let server: RunningServer;
const open: RunningServer[] = [];

type Headers = Record<string, string | string[]>;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  code: string | undefined;
  reason: string | undefined;
}

async function boot(env: Record<string, string> = {}): Promise<RunningServer> {
  const dir = fs.mkdtempSync(path.join(root, 'server-'));
  const started = await startServer({
    envOverrides: {
      HOST: '127.0.0.1',
      PORT: '0',
      AI_COLLAB_DATA_DIR: path.join(dir, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
      TAILSCALE_ALLOWED_LOGINS: `${ALICE},${BOB}`,
      ALLOWED_HOSTS: HOST,
      LOG_LEVEL: 'error',
      CAFFEINATE_MODE: 'off',
      ...env,
    },
    configOptions: { envFilePath: null, baseEnv: {} },
    publicDir: dir,
    skipPidLock: true,
    skipCaffeinate: true,
    skipStartupQr: true,
    skipSignalHandlers: true,
    pushSender: async () => {},
  });
  open.push(started);
  return started;
}

function send(
  to: RunningServer,
  method: string,
  url: string,
  headers: Headers = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const known = 'content-length' in headers || 'transfer-encoding' in headers || body === undefined;
    const sent = known ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) };
    const req = http.request({ host: '127.0.0.1', port: to.port, method, path: url, headers: sent }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      res.on('end', () => {
        req.destroy();
        let error: { code?: string; reason?: string } | undefined;
        try {
          error = (JSON.parse(text) as { error?: typeof error }).error;
        } catch {
          // Not every answer is JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, code: error?.code, reason: error?.reason });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const post = (to: RunningServer, url: string, headers: Headers, body: unknown = {}) =>
  send(to, 'POST', url, { 'content-type': 'application/json', ...headers }, JSON.stringify(body));

/** A paired device: its cookie, and the headers that Tailscale adds for its owner. */
function device(to: RunningServer, opts: { login?: string | null; expiresAt?: number } = {}) {
  const token = `token-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const session = to.repo.createSession({
    tokenHash: sha256Hex(token),
    deviceLabel: 'Phone',
    tailscaleLogin: opts.login === undefined ? ALICE : opts.login,
    expiresAt: opts.expiresAt ?? Date.now() + DAY,
  });
  return { id: session.id, cookie: `${COOKIE}=${token}`, token };
}

const viaTailscale = (login: string | string[] = ALICE): Headers => ({
  host: HOST,
  'x-forwarded-proto': 'https',
  'tailscale-user-login': login,
});

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-auth-'));
  server = await boot();
});

afterAll(async () => {
  for (const started of open) await started.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the paired device', () => {
  const cases: Array<[string, () => Headers, number, string?]> = [
    ['is let in', () => ({ ...viaTailscale(), cookie: device(server).cookie }), 200],
    ['needs a cookie', () => viaTailscale(), 401, 'AUTH_UNPAIRED'],
    ['needs a cookie the app gave out', () => ({ ...viaTailscale(), cookie: `${COOKIE}=made-up` }), 401, 'AUTH_UNPAIRED'],
    [
      'needs the cookie under its protected name',
      () => ({ ...viaTailscale(), cookie: `ai_collab_session=${device(server).token}` }),
      401,
      'AUTH_UNPAIRED',
    ],
    [
      'is refused after its access was taken away',
      () => {
        const phone = device(server);
        server.repo.revokeSession(phone.id);
        return { ...viaTailscale(), cookie: phone.cookie };
      },
      401,
      'AUTH_UNPAIRED',
    ],
    [
      'is refused after 30 days',
      () => ({ ...viaTailscale(), cookie: device(server, { expiresAt: Date.now() - 1 }).cookie }),
      401,
      'AUTH_UNPAIRED',
    ],
    [
      'is refused for another person, even an allowed one',
      () => ({ ...viaTailscale(BOB), cookie: device(server).cookie }),
      403,
      'TAILSCALE_USER_DENIED',
    ],
    ['needs Tailscale to say who it is', () => ({ host: HOST, cookie: device(server).cookie }), 403, 'TAILSCALE_USER_DENIED'],
    [
      'needs a person on the list',
      () => ({ ...viaTailscale('eve@example.com'), cookie: device(server, { login: null }).cookie }),
      403,
      'TAILSCALE_USER_DENIED',
    ],
    [
      'needs exactly one person',
      () => ({ ...viaTailscale([ALICE, BOB]), cookie: device(server, { login: null }).cookie }),
      403,
      'TAILSCALE_USER_DENIED',
    ],
  ];

  it.each(cases)('%s', async (_name, headers, status, code) => {
    expect(await send(server, 'GET', '/api/threads', headers())).toMatchObject({ status, code });
  });

  it('is not enough when an address that is no Tailscale login was allowed by mistake', async () => {
    // Two logins in one header arrive as one text. It must not be compared as if it were one login.
    const odd = await boot({ TAILSCALE_ALLOWED_LOGINS: ALICE });
    odd.config.tailscaleAllowedLogins.push(`${ALICE}, ${BOB}`);
    const headers = { ...viaTailscale([ALICE, BOB]), cookie: device(odd, { login: null }).cookie };
    expect(await send(odd, 'GET', '/api/threads', headers)).toMatchObject({ status: 403 });
  });

  it('hears whether its account or its address is the problem, and never which account is right', async () => {
    const status = (to: RunningServer, headers: Headers) => send(to, 'GET', '/api/auth/status', headers);
    const replies = [
      await status(server, viaTailscale('eve@example.com')),
      await status(await boot({ TAILSCALE_ALLOWED_LOGINS: '' }), viaTailscale('eve@example.com')),
      await status(server, { ...viaTailscale(BOB), cookie: device(server).cookie }),
      await status(server, { host: HOST }),
    ];
    expect(replies.map((reply) => reply.reason)).toEqual(['account_not_allowed', 'no_account_allowed', 'account_changed', undefined]);
    for (const { status: code, text } of replies) {
      expect(code).toBe(403);
      expect(text).not.toContain('@');
    }
    expect((await send(server, 'POST', '/api/auth/pair', { ...viaTailscale('eve@example.com'), 'content-type': 'application/json' }, '{}')).reason).toBe(
      'account_not_allowed',
    );
  });

  it('is told apart by capital letters in a login only', async () => {
    const headers = { ...viaTailscale('Alice@Example.com'), cookie: device(server).cookie };
    expect((await send(server, 'GET', '/api/threads', headers)).status).toBe(200);
  });
});

describe('the command on this Mac', () => {
  const local = (extra: Headers = {}): Headers => ({
    host: `127.0.0.1:${server.port}`,
    'x-ai-collab-cli-token': server.cliToken,
    ...extra,
  });

  const cases: Array<[string, () => Headers, number]> = [
    ['is let in with its token', () => local(), 200],
    ['needs the right token', () => local({ 'x-ai-collab-cli-token': 'x'.repeat(server.cliToken.length) }), 401],
    ['needs the whole token', () => local({ 'x-ai-collab-cli-token': server.cliToken.slice(0, -1) }), 401],
    ['needs a token at all', () => local({ 'x-ai-collab-cli-token': '' }), 401],
    ['is refused through Tailscale', () => local({ 'tailscale-user-login': ALICE }), 401],
    ['is refused through a proxy that names the caller', () => local({ 'x-forwarded-for': '192.0.2.1' }), 401],
    ['is refused through a proxy that names the protocol', () => local({ 'x-forwarded-proto': 'http' }), 401],
    ['is refused under a public name', () => local({ host: HOST }), 401],
    [
      'does not fall back to a cookie after a wrong token',
      () => ({ ...viaTailscale(), cookie: device(server).cookie, 'x-ai-collab-cli-token': 'wrong' }),
      401,
    ],
  ];

  it.each(cases)('%s', async (_name, headers, status) => {
    expect((await send(server, 'GET', '/api/threads', headers())).status).toBe(status);
  });

  it('keeps its token in a file only the owner can read, and replaces one that is too short', () => {
    const file = path.join(fs.mkdtempSync(path.join(root, 'token-')), 'inner', 'cli-token');
    const token = ensureCliToken(file);
    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    expect(ensureCliToken(file)).toBe(token);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.writeFileSync(file, 'short');
    expect(ensureCliToken(file)).not.toBe('short');
  });
});

describe('where a request comes from', () => {
  /** Asks the rules directly, for callers that a test on one computer cannot have. */
  async function ask(headers: Record<string, string>, from: string, deps: Partial<AuthDeps> = {}) {
    let result: ReturnType<typeof evaluateRequestAuth> | undefined;
    const app = new Hono();
    app.get('/', (c) => {
      result = evaluateRequestAuth(c, {
        config: server.config,
        repo: server.repo,
        logger: server.logger,
        cliToken: server.cliToken,
        ...deps,
      });
      return c.text('');
    });
    await app.request('/', { headers }, { incoming: { socket: { remoteAddress: from } } });
    return result!.ok ? result!.auth.kind : result!.reason;
  }

  const cli = (token: string) => ({ host: '127.0.0.1:8787', 'x-ai-collab-cli-token': token });
  const paired = () => ({ 'tailscale-user-login': ALICE, cookie: device(server).cookie });
  const open = () => ({ ...server.config, devNoAuth: true, tailscaleAllowedLogins: [] });

  it.each([
    ['127.0.0.1', 'cli', 'session', 'dev_no_auth'],
    ['::1', 'cli', 'session', 'dev_no_auth'],
    ['::ffff:127.0.0.1', 'cli', 'session', 'dev_no_auth'],
    ['192.0.2.7', 'invalid_cli_token', 'untrusted_tailscale_header_source', 'missing_session_cookie'],
  ])('%s: %s, %s, %s', async (from, withToken, withCookie, inDevelopment) => {
    expect(await ask(cli(server.cliToken), from)).toBe(withToken);
    expect(await ask(paired(), from)).toBe(withCookie);
    expect(await ask({ host: 'localhost' }, from, { config: open() })).toBe(inDevelopment);
  });

  it('does not believe a login name when the app can be reached without Tailscale', async () => {
    const config = { ...server.config, trustTailscaleHeaders: false };
    expect(await ask(paired(), '127.0.0.1', { config })).toBe('untrusted_tailscale_header_source');
  });

  it('accepts no command token that is short or missing', async () => {
    expect(await ask(cli('short'), '127.0.0.1', { cliToken: 'short' })).toBe('invalid_cli_token');
    expect(await ask(cli(''), '127.0.0.1', { cliToken: null })).toBe('invalid_cli_token');
  });

  it('compares secrets completely', () => {
    expect(timingSafeStringEqual('abc', 'abc')).toBe(true);
    for (const other of ['abd', 'ab', 'abcd', '']) expect(timingSafeStringEqual('abc', other)).toBe(false);
  });
});

describe('development without a login', () => {
  let dev: RunningServer;
  let onlyListed: RunningServer;
  let unlisted: RunningServer;
  beforeAll(async () => {
    unlisted = await boot({ TAILSCALE_ALLOWED_LOGINS: '' });
    dev = await boot({ AI_COLLAB_DEV_NO_AUTH: 'true', TAILSCALE_ALLOWED_LOGINS: '' });
    onlyListed = await boot({ AI_COLLAB_DEV_NO_AUTH: 'true' });
  });

  const cases: Array<[string, () => [RunningServer, Headers], number]> = [
    ['is open on this Mac', () => [dev, {}], 200],
    ['is closed unless it was asked for', () => [unlisted, {}], 401],
    ['is closed as soon as logins are listed', () => [onlyListed, {}], 403],
    ['is closed under a public name', () => [dev, { host: HOST }], 401],
    ['is closed through Tailscale', () => [dev, { 'tailscale-user-login': ALICE }], 403],
    ['is closed through a proxy that names the caller', () => [dev, { 'x-forwarded-for': '192.0.2.1' }], 401],
    ['is closed through a proxy that names the protocol', () => [dev, { 'x-forwarded-proto': 'http' }], 401],
  ];

  it.each(cases)('%s', async (_name, request, status) => {
    const [to, headers] = request();
    expect((await send(to, 'GET', '/api/threads', headers)).status).toBe(status);
  });

  it('takes no request from a page that is not on the web', async () => {
    const origin = `ftp://127.0.0.1:${dev.port}`;
    expect((await post(dev, '/api/threads', { origin }, { title: 'T' })).status).toBe(403);
    expect((await post(dev, '/api/threads', { origin: origin.replace('ftp', 'http') }, { title: 'T' })).status).toBe(201);
  });

  it('needs logins on the list before it accepts Tailscale at all', async () => {
    const headers = { ...viaTailscale(), cookie: device(unlisted).cookie };
    expect(await send(unlisted, 'GET', '/api/threads', headers)).toMatchObject({
      status: 403,
      code: 'TAILSCALE_USER_DENIED',
    });
  });
});

describe('a Shortcuts token', () => {
  const token = (scopes: string[], raw = `shortcut-${Math.random().toString(36).slice(2)}-0123456789`) => {
    const { id } = server.repo.createAutomationToken({ label: 'Shortcut', tokenHash: sha256Hex(raw), scopes });
    return { id, raw };
  };
  const bearer = (raw: string): Headers => ({ ...viaTailscale(), authorization: `Bearer ${raw}` });

  const cases: Array<[string, () => Headers, number]> = [
    ['is let in', () => bearer(token(['shortcuts:ask']).raw), 202],
    ['is needed', () => viaTailscale(), 401],
    ['has to be known', () => bearer('unknown-0123456789-0123456789'), 401],
    ['has to be sent as a bearer token', () => ({ ...viaTailscale(), authorization: token(['shortcuts:ask']).raw }), 401],
    ['has to be long', () => bearer(token(['shortcuts:ask'], 'short-token').raw), 401],
    ['has to be allowed to ask', () => bearer(token(['something:else']).raw), 403],
    [
      'is refused after it was taken away',
      () => {
        const { id, raw } = token(['shortcuts:ask']);
        server.repo.revokeAutomationToken(id);
        return bearer(raw);
      },
      401,
    ],
    ['needs Tailscale to say who it is', () => ({ ...bearer(token(['shortcuts:ask']).raw), 'tailscale-user-login': '' }), 403],
    ['cannot be replaced by a paired device', () => ({ ...viaTailscale(), cookie: device(server).cookie }), 401],
  ];

  it.each(cases)('%s', async (_name, headers, status) => {
    const threads = server.repo.listThreadSummaries().length;
    expect((await post(server, '/api/shortcuts/ask', headers(), { prompt: 'Hello' })).status).toBe(status);
    expect(server.repo.listThreadSummaries().length).toBe(threads + (status === 202 ? 1 : 0));
  });

  it('opens nothing else', async () => {
    const headers = bearer(token(['shortcuts:ask']).raw);
    expect((await send(server, 'GET', '/api/threads', headers)).status).toBe(401);
  });
});

describe('every other address of the app', () => {
  const PUBLIC = ['GET /api/health', 'GET /api/auth/status', 'POST /api/auth/pair', 'POST /api/shortcuts/ask'];

  it('needs a paired device', async () => {
    const routes = new Set(
      server.app.routes.filter((r) => r.path.startsWith('/api/') && r.method !== 'ALL').map((r) => `${r.method} ${r.path}`),
    );
    expect(routes.size).toBeGreaterThan(40);
    for (const route of PUBLIC) expect(routes.delete(route)).toBe(true);
    for (const route of routes) {
      const [method, url] = route.split(' ') as [string, string];
      const headers = { ...viaTailscale(), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) };
      const reply = await send(server, method, url.replace(/:\w+/g, 'x'), headers, method === 'GET' ? undefined : '{}');
      expect([route, reply.status, reply.code]).toEqual([route, 401, 'AUTH_UNPAIRED']);
    }
  });
});

describe('pairing', () => {
  let home: RunningServer;
  beforeEach(async () => {
    home = await boot();
  });
  const pair = (body: unknown, headers: Headers = viaTailscale()) => post(home, '/api/auth/pair', headers, body);
  const offer = (ttlMs?: number) => createPairingOffer(home.repo, home.config, { ttlMs });

  it('gives a cookie that scripts and other sites cannot use', async () => {
    const reply = await pair({ pin: offer().pin, deviceLabel: 'Phone' });
    expect(reply.status).toBe(200);
    const [cookie, ...rest] = reply.headers['set-cookie']!;
    expect(rest).toEqual([]);
    const [value, ...attributes] = cookie!.split('; ');
    expect(value).toMatch(/^__Host-ai_collab_session=[\w-]{43}$/);
    // Three times as long as the access lasts, so that the device can be told why it ended.
    expect(attributes.sort()).toEqual(['HttpOnly', 'Max-Age=7776000', 'Path=/', 'SameSite=Strict', 'Secure']);

    const [session] = home.repo.listActiveSessions();
    expect(session).toMatchObject({ tailscaleLogin: ALICE, deviceLabel: 'Phone' });
    expect(session!.expiresAt).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect((await send(home, 'GET', '/api/threads', { ...viaTailscale(), cookie: value! })).status).toBe(200);
  });

  it('gives a cookie without Secure only to a browser on the Mac itself', async () => {
    home = await boot({ TAILSCALE_ALLOWED_LOGINS: '' });
    const reply = await pair({ pin: offer().pin }, {});
    expect(reply.status).toBe(200);
    const [value, ...attributes] = reply.headers['set-cookie']![0]!.split('; ');
    expect(value).toMatch(/^ai_collab_session=[\w-]{43}$/);
    expect(attributes.sort()).toEqual(['HttpOnly', 'Max-Age=7776000', 'Path=/', 'SameSite=Strict']);

    const list = (headers: Headers) => send(home, 'GET', '/api/threads', { ...headers, cookie: value! });
    expect((await list({})).status).toBe(200);
    expect((await list({ host: HOST })).status).toBe(401);
    expect((await list({ 'x-forwarded-proto': 'https' })).status).toBe(401);
    const signOut = await post(home, '/api/auth/logout', { cookie: value! });
    expect(signOut.headers['set-cookie']!.join('\n')).toMatch(/(^|\n)ai_collab_session=; Max-Age=0/);
    expect((await list({})).status).toBe(401);
  });

  it('works once, and for one device per offer', async () => {
    const first = offer();
    expect((await pair({ token: first.qrToken })).status).toBe(200);
    expect((await pair({ token: first.qrToken })).status).toBe(401);
    expect((await pair({ pin: first.pin })).status).toBe(401);
    const second = offer();
    offer();
    expect((await pair({ pin: second.pin })).status).toBe(401);
    expect(home.repo.listActiveSessions()).toHaveLength(1);
  });

  it('ends after its time', async () => {
    const old = offer(-1);
    expect((await pair({ pin: old.pin })).status).toBe(401);
    expect((await pair({ token: old.qrToken })).status).toBe(401);
    expect(offer().expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
  });

  it('is only for people on the list, whatever they know', async () => {
    const { pin } = offer();
    expect((await pair({ pin }, viaTailscale('eve@example.com'))).status).toBe(403);
    expect((await pair({ pin }, { host: HOST })).status).toBe(403);
    expect((await pair({ pin })).status).toBe(200);
  });

  it('takes a browser for the same device again only for the same person', async () => {
    const old = device(home, { expiresAt: Date.now() - 1 });
    const goOn = vi.spyOn(home.schedules, 'signedInAgain');
    expect((await pair({ pin: offer().pin }, { ...viaTailscale(BOB), cookie: old.cookie })).status).toBe(200);
    expect(goOn).not.toHaveBeenCalled();
    expect((await pair({ pin: offer().pin }, { ...viaTailscale(ALICE), cookie: old.cookie })).status).toBe(200);
    expect(goOn).toHaveBeenCalledExactlyOnceWith(old.id, expect.anything());
  });

  it('stops after 15 tries in five minutes, also for the right code', async () => {
    for (let i = 0; i < 15; i += 1) expect((await pair({ pin: '000000' })).status).toBe(401);
    expect(await pair({ token: offer().qrToken })).toMatchObject({ status: 429, code: 'AUTH_PIN_LOCKED' });
  });

  it('counts the tries of one address, of all addresses, and forgets them after five minutes', () => {
    let now = 1_000_000;
    const limiter = new PairingRateLimiter({ now: () => now });
    for (let i = 0; i < 15; i += 1) limiter.record('a');
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 300 });
    expect(limiter.check('b').allowed).toBe(true);
    for (let i = 0; i < 24; i += 1) limiter.record(`other-${i}`);
    expect(limiter.check('b').allowed).toBe(true);
    limiter.record('last');
    expect(limiter.check('b')).toEqual({ allowed: false, retryAfterSeconds: 300 });
    now += 5 * 60_000 - 1;
    expect(limiter.check('b').allowed).toBe(false);
    now += 1;
    expect(limiter.check('a').allowed).toBe(true);
  });
});

describe('ending access', () => {
  const thread = () => server.repo.createThread({ title: 'T', defaultAgents: ['claude'] });

  /** An open event stream, and what came through it by the time the server ended it. */
  async function stream(cookie: string, threadId = thread().id) {
    const headers = { ...viaTailscale(), cookie };
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: server.port, path: `/api/threads/${threadId}/events`, headers }, resolve)
        .on('error', reject);
    });
    let text = '';
    res.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
    return { ended: new Promise<string>((resolve) => res.once('close', () => resolve(text))) };
  }

  it('signs a device out and closes only its streams', async () => {
    const mine = device(server);
    const other = device(server);
    const streams = [await stream(mine.cookie), await stream(other.cookie)] as const;
    const reply = await post(server, '/api/auth/logout', { ...viaTailscale(), cookie: mine.cookie });
    expect(reply.headers['set-cookie']).toEqual([
      `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`,
    ]);
    await streams[0].ended;
    const waited = await Promise.race([streams[1].ended.then(() => 'ended'), new Promise((r) => setTimeout(r, 100, 'open'))]);
    expect(waited).toBe('open');
    expect((await send(server, 'GET', '/api/threads', { ...viaTailscale(), cookie: mine.cookie })).status).toBe(401);
    expect((await send(server, 'GET', '/api/threads', { ...viaTailscale(), cookie: other.cookie })).status).toBe(200);

    await send(server, 'DELETE', `/api/auth/sessions/${other.id}`, { ...viaTailscale(), cookie: device(server).cookie });
    await streams[1].ended;
  });

  it('sends nothing more to a device whose 30 days are over', async () => {
    const phone = device(server);
    const { id } = thread();
    const { ended } = await stream(phone.cookie, id);
    const rename = (title: string) =>
      server.eventBus.publish({ threadId: id, type: 'thread.updated', payload: { title } });
    rename('before');
    await new Promise((r) => setTimeout(r, 50));
    server.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', Date.now() - 1, phone.id);
    rename('after');
    const received = await ended;
    expect(received).toContain('before');
    expect(received).not.toContain('after');
  });

  it('signs every device out at once and closes all streams', async () => {
    const [mine, other] = [device(server), device(server)];
    const streams = [await stream(mine.cookie), await stream(other.cookie)];
    const reply = await post(server, '/api/auth/sessions/revoke-all', { ...viaTailscale(), cookie: mine.cookie });
    expect(reply.status).toBe(200);
    await Promise.all(streams.map((s) => s.ended));
    for (const { cookie } of [mine, other]) {
      expect((await send(server, 'GET', '/api/threads', { ...viaTailscale(), cookie })).status).toBe(401);
    }
  });
});

describe('requests from other sites', () => {
  const headers = (extra: Headers): Headers => ({
    ...viaTailscale(),
    cookie: device(server).cookie,
    'content-type': 'application/json',
    ...extra,
  });
  const cases: Array<[string, Headers, number]> = [
    ['the app itself', { origin: `https://${HOST}`, 'sec-fetch-site': 'same-origin' }, 201],
    ['a request the browser marks as foreign', { 'sec-fetch-site': 'cross-site' }, 403],
    ['a neighbouring site', { 'sec-fetch-site': 'same-site' }, 403],
    ['a page without an address', { origin: 'null' }, 403],
    ['an address that is none', { origin: 'nonsense' }, 403],
    ['the same address without encryption', { origin: `http://${HOST}` }, 403],
    ['another site', { origin: 'https://example.com' }, 403],
    ['another address of this app', { origin: 'https://127.0.0.1:PORT' }, 403],
    ['a form', { 'content-type': 'application/x-www-form-urlencoded' }, 415],
    ['plain text', { 'content-type': 'text/plain' }, 415],
  ];

  it.each(cases)('%s', async (_name, extra, status) => {
    const sent = Object.fromEntries(
      Object.entries(extra).map(([k, v]) => [k, String(v).replace('PORT', String(server.port))]),
    );
    const reply = await send(server, 'POST', '/api/threads', headers(sent), JSON.stringify({ title: 'T' }));
    expect(reply.status).toBe(status);
  });

  it('a deletion with a body that is not JSON', async () => {
    const thread = server.repo.createThread({ title: 'T', defaultAgents: ['claude'] });
    const sent = headers({ 'content-type': 'text/plain' });
    expect((await send(server, 'DELETE', `/api/threads/${thread.id}`, sent, 'x')).status).toBe(415);
    delete sent['content-type'];
    expect((await send(server, 'DELETE', `/api/threads/${thread.id}`, sent)).status).toBe(200);
  });
});

describe('the size of a request', () => {
  const KB = 1024;
  /** Announces a body of this size, or sends it without saying how large it is. */
  const size = (url: string, bytes: number, announced = true) =>
    new Promise<number>((resolve, reject) => {
      const headers = {
        ...viaTailscale(),
        'content-type': 'application/json',
        ...(announced ? { 'content-length': String(bytes) } : { 'transfer-encoding': 'chunked' }),
      };
      const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: url, headers }, (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', reject);
      if (announced) req.flushHeaders();
      else req.end('x'.repeat(bytes));
    });

  it('is limited, and larger only where pictures and files are sent', async () => {
    expect(await size('/api/threads', 256 * KB)).toBe(401);
    expect(await size('/api/threads', 256 * KB + 1)).toBe(413);
    expect(await size('/api/threads', 256 * KB + 1, false)).toBe(413);
    for (const route of ['runs', 'waiting', 'workflows']) {
      expect(await size(`/api/threads/x/${route}`, 8 * KB * KB)).toBe(401);
      expect(await size(`/api/threads/x/${route}`, 8 * KB * KB + 1)).toBe(413);
    }
  });
});
