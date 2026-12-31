import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeUnreferencedAttachments } from '../src/server/attachments.js';
import { startServer } from '../src/server/index.js';
import { createPairingOffer } from '../src/server/security/auth.js';
import type { SearchAnswer } from '../src/shared/search.js';
import type { AttachmentInfo, MessageRecord, RunRecord, RunRoundRecord, ThreadSummary } from '../src/shared/types.js';
import { bootEngine, closeAll, fenced } from './engine-harness.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  await closeAll();
});

type Engine = Awaited<ReturnType<typeof bootEngine>>;

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** `fetch` decompresses without a word, so what is on the wire needs a plain request. */
function get(baseUrl: string, route: string, headers: Record<string, string> = {}): Promise<Raw> {
  return new Promise((resolve, reject) => {
    http
      .get(`${baseUrl}${route}`, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on('error', reject);
  });
}

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const image = (filename = 'plan.png') => ({
  filename,
  mimeType: 'image/png',
  dataBase64: PIXEL.toString('base64'),
  sizeBytes: PIXEL.length,
});
const stored = (e: Engine) => fs.readdirSync(path.join(e.root, 'app/data/attachments'));

async function ask(e: Engine, threadId: string, body: Record<string, unknown> = {}) {
  const res = await e.api<{ run: RunRecord; deduplicated: boolean }>(`/api/threads/${threadId}/runs`, 'POST', {
    content: 'What is on this plan?',
    mode: 'parallel',
    selectedAgents: ['claude'],
    attachments: [image()],
    ...body,
  });
  if (res.status === 202) await e.finish(res.body.run.id);
  return res;
}

describe('attached images', () => {
  it('are listed with the conversation and can be opened, without saying where they are stored', async () => {
    const e = await bootEngine();
    const thread = e.thread();
    const { body } = await ask(e, thread.id);
    const snapshot = await e.api<{ attachments: AttachmentInfo[] }>(`/api/threads/${thread.id}`);
    const [info] = snapshot.body.attachments;
    expect(snapshot.body.attachments).toEqual([
      { id: info!.id, messageId: body.run.triggerMsgId, filename: 'plan.png', mimeType: 'image/png', sizeBytes: PIXEL.length },
    ]);
    expect(JSON.stringify([snapshot.body, e.events(body.run.id, 'run.started')])).not.toContain('app/data');
    expect(e.events(body.run.id, 'run.started')[0]!.payload.attachments).toEqual(snapshot.body.attachments);

    const file = await get(e.server.baseUrl, `/api/attachments/${info!.id}`);
    expect(file.body.equals(PIXEL)).toBe(true);
    expect(file.headers).toMatchObject({
      'content-type': 'image/png',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    expect((await get(e.server.baseUrl, `/api/attachments/${crypto.randomUUID()}`)).status).toBe(404);
  });

  it('are deleted from the disk together with their conversation', async () => {
    const e = await bootEngine();
    const [first, second] = [e.thread(), e.thread()];
    await ask(e, first.id, { attachments: [image('a.png'), image('b.png')] });
    await ask(e, second.id);
    expect(stored(e)).toHaveLength(3);
    await e.api(`/api/threads/${first.id}`, 'DELETE');
    expect(stored(e)).toHaveLength(1);
  });

  it('are not left behind by a message that was refused or sent twice', async () => {
    const e = await bootEngine();
    const thread = e.thread();
    expect((await ask(e, 'no-such-thread')).status).toBe(404);
    expect((await ask(e, thread.id, { attachments: [image(), { ...image(), dataBase64: '=' }] })).status).toBe(400);
    expect(stored(e)).toEqual([]);
    await ask(e, thread.id, { idempotencyKey: 'same' });
    expect((await ask(e, thread.id, { idempotencyKey: 'same' })).body.deduplicated).toBe(true);
    expect(stored(e)).toHaveLength(1);
  });

  it('that belong to no message are removed after a week, and nothing else is', async () => {
    const e = await bootEngine();
    await ask(e, e.thread().id);
    const dir = path.join(e.root, 'app/data/attachments');
    const [used] = stored(e);
    const orphan = `${crypto.randomUUID()}.png`;
    for (const name of [orphan, 'notes.txt']) fs.writeFileSync(path.join(dir, name), 'x');
    const inDays = (days: number) => Date.now() + days * 24 * 60 * 60 * 1000;
    expect(removeUnreferencedAttachments(dir, e.server.repo, inDays(6))).toBe(0);
    expect(removeUnreferencedAttachments(dir, e.server.repo, inDays(8))).toBe(1);
    expect(stored(e).sort()).toEqual([used, 'notes.txt'].sort());
  });
});

it('returns every run and round of a long conversation, so that no message loses its place', async () => {
  const e = await bootEngine();
  const thread = e.thread();
  const { repo } = e.server;
  for (let i = 0; i < 60; i += 1) {
    const { run } = repo.createRun({
      threadId: thread.id, mode: 'council', quality: 'fast', selectedAgents: ['claude'], promptBundleVersion: 'x', serverBootId: 'x',
    });
    const round = repo.createRound({ runId: run.id, roundIndex: 1, roundKind: 'independent' });
    repo.createMessage({ threadId: thread.id, runId: run.id, roundId: round.id, role: 'assistant', kind: 'reply', agentId: 'claude', content: `answer ${i}` });
    repo.updateRunStatus(run.id, 'completed');
  }
  const { body } = await e.api<{ runs: RunRecord[]; rounds: RunRoundRecord[]; messages: MessageRecord[] }>(
    `/api/threads/${thread.id}`,
  );
  const runs = new Set(body.runs.map((r) => r.id));
  const rounds = new Map(body.rounds.map((r) => [r.id, r.runId]));
  expect(runs.size).toBe(60);
  expect(body.messages.filter((m) => !runs.has(m.runId!) || rounds.get(m.roundId!) !== m.runId)).toEqual([]);
});

describe('requests that name something that does not exist', () => {
  it('refuses a profile that is gone instead of failing', async () => {
    const e = await bootEngine();
    const thread = e.thread();
    const created = await e.api<{ error: { message: string } }>('/api/threads', 'POST', { profileId: 'gone' });
    const changed = await e.api<{ error: { message: string } }>(`/api/threads/${thread.id}`, 'PATCH', { profileId: 'gone' });
    for (const res of [created, changed]) {
      expect(res).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining('no longer exists') } } });
    }
    const profile = e.server.repo.createProfile({ name: 'Shop', kind: 'project', contentMd: 'x' });
    expect((await e.api(`/api/threads/${thread.id}`, 'PATCH', { profileId: profile.id })).status).toBe(200);
  });
});

it('never writes notes over that another device has changed, and takes the same change twice', async () => {
  const e = await bootEngine();
  type Notes = { profile: { id: string; contentMd: string; updatedAt: number } };
  const { profile } = (await e.api<Notes>('/api/profiles', 'POST', { name: 'About me', kind: 'user_default', contentMd: 'Teacher' })).body;
  const save = (contentMd: string, basedOn?: number) => e.api<Notes>(`/api/profiles/${profile.id}`, 'PATCH', { contentMd, basedOn });
  const now = vi.spyOn(Date, 'now');
  cleanups.push(() => now.mockRestore());
  now.mockReturnValue(profile.updatedAt + 5);
  expect((await save('Baker', profile.updatedAt)).status).toBe(200);
  // The answer to it was lost on the way.
  expect((await save('Baker', profile.updatedAt)).status).toBe(200);
  expect((await save('Pilot', profile.updatedAt)).status).toBe(409);
  expect(e.server.repo.getProfile(profile.id)!.contentMd).toBe('Baker');
  expect((await save('Pilot', profile.updatedAt + 5)).status).toBe(200);
  // A page from before this update says nothing about it.
  expect((await save('Sailor')).status).toBe(200);
});

it('says that the disk is full instead of only that something went wrong', async () => {
  const e = await bootEngine();
  const { id } = e.thread();
  type Failed = { error: { message: string } };
  const FULL = 'The disk of your Mac is full. Free some space, then try again.';

  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  const picture = await ask(e, id).finally(() => write.mockRestore());
  expect([picture.status, (picture.body as unknown as Failed).error.message]).toEqual([500, FULL]);

  // The database may not grow any more, which SQLite reports the same way.
  e.server.repo.db.exec('PRAGMA max_page_count = 1');
  const title = 'Long '.repeat(30);
  let answer = await e.api<Failed>('/api/threads', 'POST', { title });
  for (let i = 0; i < 500 && answer.status === 201; i += 1) answer = await e.api<Failed>('/api/threads', 'POST', { title });
  expect([answer.status, answer.body.error.message]).toEqual([500, FULL]);
});

it('moves a conversation out of the list and back without making it look new', async () => {
  const e = await bootEngine();
  const { id } = e.thread({ title: 'Street party' });
  e.server.repo.db.run('UPDATE threads SET updated_at = 1000 WHERE id = ?', id);
  const list = async (query = '') =>
    (await e.api<{ threads: ThreadSummary[] }>(`/api/threads${query}`)).body.threads.map((t) => [t.title, t.updatedAt]);
  const change = (body: unknown) => e.api(`/api/threads/${id}`, 'PATCH', body);

  await change({ pinned: true, title: 'Party' });
  expect([await list(), await list('?filter=archived')]).toEqual([[['Party', 1000]], []]);
  await change({ archived: true });
  expect([await list(), await list('?filter=archived')]).toEqual([[], [['Party', 1000]]]);
  const found = await e.api<SearchAnswer>('/api/search?q=party');
  expect(found.body.conversations).toMatchObject([{ threadId: id, archived: true }]);
  await change({ archived: false });
  expect(await list()).toEqual([['Party', 1000]]);

  await change({ archived: true });
  const run = await e.start(id, 'parallel');
  await e.finish(run.id);
  expect((await list()).map(([title]) => title)).toEqual(['Party']);
});

it('writes the decision and what was chosen into the export', async () => {
  const e = await bootEngine();
  e.h.script = (call) =>
    call.phase === 'synthesis'
      ? fenced('SYNTHESIS', 'ai-collab-verdict', {
          consensus: 'split',
          confidence: 0.6,
          decision_card: {
            prompt: 'Which day?',
            options: [
              { id: 'sat', label: 'Saturday', description: 'More people', action: 'apply_brief' },
              { id: 'sun', label: 'Sunday', action: 'followup' },
            ],
          },
        })
      : undefined;
  const thread = e.thread();
  const run = await e.start(thread.id, 'council');
  await e.finish(run.id);
  const read = async () => (await get(e.server.baseUrl, `/api/threads/${thread.id}/export`)).body.toString();
  expect(await read()).toContain('**Decision: Which day?**\n\n- [ ] Saturday: More people\n- [ ] Sunday\n\nNot decided yet.');
  await e.api(`/api/decisions/${e.messages(run.id, 'synthesis')[0]!.id}/resolve`, 'POST', { optionId: 'sat' });
  expect(await read()).toMatch(/- \[x\] Saturday: More people\n- \[ \] Sunday\n\nChosen: Saturday \(\d+ \w+ \d{4}, \d\d:\d\d\)/);
});

it('leaves no empty conversation behind when a Shortcut could not start its question', async () => {
  const e = await bootEngine();
  const created = await e.api<{ token: string }>('/api/tokens', 'POST', { label: 'Phone' });
  const send = (prompt: string) =>
    fetch(`${e.server.baseUrl}/api/shortcuts/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.body.token}` },
      body: JSON.stringify({ prompt, agents: ['claude'] }),
    });
  e.server.hooks.onBeforeTurn('refuse', () => ({ action: 'veto', code: 'BUDGET_EXCEEDED', message: 'No.', status: 402 }));
  expect((await send('Hello')).status).toBe(402);
  expect(e.server.repo.listThreadSummaries()).toEqual([]);
});

describe('compression', () => {
  const GZIP = { 'Accept-Encoding': 'gzip, deflate, br' };

  it('compresses a large conversation and leaves small answers alone', async () => {
    const e = await bootEngine();
    const thread = e.thread();
    e.server.repo.createMessage({ threadId: thread.id, role: 'user', kind: 'prompt', content: 'Straße '.repeat(5000) });
    const route = `/api/threads/${thread.id}`;
    const [plain, zipped, refused, small] = await Promise.all([
      get(e.server.baseUrl, route),
      get(e.server.baseUrl, route, GZIP),
      get(e.server.baseUrl, route, { 'Accept-Encoding': 'gzip;q=0, br' }),
      get(e.server.baseUrl, '/api/health', GZIP),
    ]);
    expect(zipped.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'Accept-Encoding', 'cache-control': 'no-store' });
    expect(zipped.headers['content-security-policy']).toBe(plain.headers['content-security-policy']);
    expect(zipped.headers['x-frame-options']).toBe('DENY');
    expect(zipped.body.length).toBeLessThan(plain.body.length / 10);
    expect(gunzipSync(zipped.body).equals(plain.body)).toBe(true);
    for (const res of [plain, refused, small]) expect(res.headers['content-encoding']).toBeUndefined();
    expect(small.body.toString()).toBe('{"status":"ok"}');
  });

  it('never touches the event stream: each event arrives while the stream is open', async () => {
    const e = await bootEngine();
    const thread = e.thread();
    const arrived = await new Promise<{ headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = http.get(`${e.server.baseUrl}/api/threads/${thread.id}/events`, { headers: GZIP }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
          if (!text.includes('thread.updated')) return;
          resolve({ headers: res.headers, text });
          req.destroy();
        });
      });
      req.on('error', reject);
      setTimeout(() => {
        void e.api(`/api/threads/${thread.id}`, 'PATCH', { title: 'x'.repeat(100) });
      }, 100);
    });
    expect(arrived.headers['content-type']).toMatch(/^text\/event-stream/);
    expect(arrived.headers['content-encoding']).toBeUndefined();
    expect(arrived.headers['cache-control']).toContain('no-transform');
  });

  it('compresses the files of the app, also after a new build, and not its pictures', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-static-'));
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(path.join(publicDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<html>one</html>');
    fs.writeFileSync(path.join(publicDir, 'assets/a.js'), 'let x = 1;\n'.repeat(500));
    fs.writeFileSync(path.join(publicDir, 'icon.png'), PIXEL);
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1', PORT: '0', AI_COLLAB_DATA_DIR: path.join(root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock', AI_COLLAB_DEV_NO_AUTH: 'true', LOG_LEVEL: 'error', CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      publicDir, skipPidLock: true, skipCaffeinate: true, skipStartupQr: true, skipSignalHandlers: true,
    });
    cleanups.push(async () => {
      await server.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const script = await get(server.baseUrl, '/assets/a.js', GZIP);
    expect(script.headers).toMatchObject({
      'content-encoding': 'gzip',
      vary: 'Accept-Encoding',
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    });
    expect(gunzipSync(script.body).toString()).toBe('let x = 1;\n'.repeat(500));
    expect((await get(server.baseUrl, '/assets/a.js')).body.toString()).toBe('let x = 1;\n'.repeat(500));
    expect((await get(server.baseUrl, '/icon.png', GZIP)).body.equals(PIXEL)).toBe(true);

    expect(gunzipSync((await get(server.baseUrl, '/t/abc', GZIP)).body).toString()).toBe('<html>one</html>');
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<html>the second build</html>');
    expect(gunzipSync((await get(server.baseUrl, '/', GZIP)).body).toString()).toBe('<html>the second build</html>');
  });
});

describe('a device whose access was taken away', () => {
  async function pairedPhone() {
    const pushed: string[] = [];
    const e = await bootEngine({ env: { AI_COLLAB_DEV_NO_AUTH: 'false' } });
    const pair = async (endpoint: string) => {
      const offer = createPairingOffer(e.server.repo, e.server.config);
      const post = (route: string, body: unknown, cookie = '') =>
        fetch(`${e.server.baseUrl}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify(body),
        });
      const res = await post('/api/auth/pair', { pin: offer.pin });
      const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
      const { sessionId } = (await res.json()) as { sessionId: string };
      e.server.repo.upsertPushSubscription({ sessionId, endpoint, p256dh: 'k', auth: 'a' });
      const status = async () => {
        const answer = await fetch(`${e.server.baseUrl}/api/auth/status`, { headers: { Cookie: cookie } });
        return { clears: answer.headers.get('clear-site-data'), ...((await answer.json()) as object) };
      };
      return { sessionId, status, logout: () => post('/api/auth/logout', {}, cookie) };
    };
    const targets = () => e.server.repo.listPushSubscriptions().map((s) => s.endpoint).sort();
    return { e, pair, targets, pushed };
  }

  it('gets no more notifications, and only that device', async () => {
    const { e, pair, targets } = await pairedPhone();
    const [lost, tablet] = [await pair('https://push.example/lost'), await pair('https://push.example/tablet')];
    e.server.repo.revokeSession(lost.sessionId);
    expect(targets()).toEqual(['https://push.example/tablet']);
    await tablet.logout();
    expect(targets()).toEqual([]);
    await pair('https://push.example/new');
    e.server.repo.revokeAllSessions();
    expect(targets()).toEqual([]);
  });

  it('is told so and clears what it stored, while an expired one keeps its drafts', async () => {
    const { e, pair } = await pairedPhone();
    const phone = await pair('https://push.example/phone');
    expect(await phone.status()).toMatchObject({ authenticated: true, clears: null });
    e.server.repo.db.run('UPDATE sessions SET expires_at = 1 WHERE id = ?', phone.sessionId);
    expect(await phone.status()).toMatchObject({ authenticated: false, accessEnded: 'expired', clears: null });
    e.server.repo.revokeSession(phone.sessionId);
    expect(await phone.status()).toMatchObject({
      authenticated: false,
      accessEnded: 'revoked',
      clears: '"cache", "storage"',
    });
  });
});
