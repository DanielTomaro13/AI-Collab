import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScheduledTask, SchedulesOverview, ScheduleView } from '../src/shared/schedules.js';
import { startServer } from '../src/server/index.js';
import { createPairingOffer, sha256Hex } from '../src/server/security/auth.js';
import { bootEngine, closeAll } from './engine-harness.js';
import { BRIEFING, LESSON } from './schedule-harness.js';

/** Scheduled tasks on the devices of the owner, with the real workflows behind them. */

afterEach(closeAll);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEB = { web: true, files: true, changes: true };
const CEILING = { antigravity: WEB, claude: WEB, grok: WEB };

type Failure = { error: { message: string; problem?: string } };

/** A server whose clock only goes on when a test says so. */
async function boot(start = '2027-01-04T06:00:00Z', opts: Parameters<typeof bootEngine>[0] = {}) {
  const time = { now: Date.parse(start), ticks: new Set<() => void>() };
  const clock = { now: () => time.now, every: (_ms: number, tick: () => void) => (time.ticks.add(tick), () => time.ticks.delete(tick)) };
  const t = await bootEngine({ ...opts, clock });
  const overview = async () => (await t.api<SchedulesOverview>('/api/schedules')).body;
  return {
    t,
    time,
    overview,
    /** Lets time go by in steps that are no gap. */
    pass(ms: number) {
      for (const end = time.now + ms; time.now < end; ) {
        time.now = Math.min(end, time.now + MINUTE);
        for (const tick of [...time.ticks]) tick();
      }
    },
    put: (id: string, body: object) => t.api<{ task: ScheduleView } & Failure>(`/api/schedules/${id}`, 'PUT', body),
    now: (id: string, body: object) => t.api<{ task: ScheduleView } & Failure>(`/api/schedules/${id}/now`, 'POST', body),
    async lineIs(id: string, state: string): Promise<ScheduleView> {
      for (let i = 0; i < 400; i++) {
        const view = (await overview()).tasks.find((task) => task.id === id)!;
        if (view.history[0]?.state === state) return view;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`The task never came to ${state}`);
    },
  };
}

describe('a scheduled task in the app', () => {
  it('runs at its time, with what it may use, and its result stands in its own conversation', async () => {
    const { t, put, pass, lineIs, overview } = await boot();
    await t.api('/api/push/subscribe', 'POST', { endpoint: 'https://web.push.apple.com/device-1', p256dh: 'key', auth: 'secret' });
    const saved = await put('briefing', { task: BRIEFING, on: true, ceiling: CEILING, from: 'morning-briefing' });
    expect(saved).toMatchObject({ status: 200, body: { task: { state: 'on', fromId: 'morning-briefing', history: [] } } });
    const threadId = saved.body.task.threadId!;
    pass(51 * MINUTE);
    const { history } = await lineIs('briefing', 'ready');
    expect(history).toMatchObject([{ state: 'ready', why: null, threadId, times: 1 }]);

    const [call] = t.calls;
    expect(t.calls).toHaveLength(1);
    expect(call!.prompt).toContain(BRIEFING.question);
    expect(`${call!.system}\n${call!.prompt}`).toContain('This is for Monday 4 January 2027, 6:50.');
    expect(call!.req).toMatchObject({ access: { web: true } });
    expect(call!.req.access?.changes ?? false).toBe(false);
    expect(t.server.repo.getThread(threadId)).toMatchObject({ title: 'Morning briefing', changeFiles: false });
    const run = t.server.repo.getRun(history[0]!.runId!)!;
    expect(run.configSnapshot).toMatchObject({
      extras: { unattended: true, partOf: { title: 'Morning briefing', task: { id: 'briefing', dueAt: Date.parse('2027-01-04T06:50:00Z'), zone: 'Europe/London' } } },
    });
    await t.waitFor(() => t.pushes.length > 0, 'the message');
    expect(t.pushes).toMatchObject([{ title: 'AI-Collab', body: 'Your 6:50 task is ready.', url: `/t/${threadId}` }]);
    expect(await overview()).toMatchObject({ usedToday: 1, news: [{ taskId: 'briefing', state: 'ready' }] });

    const { body } = await t.api<{ task: ScheduleView | null }>(`/api/threads/${threadId}/extras`);
    expect(body.task).toMatchObject({ id: 'briefing', history: [{ runId: run.id }] });
    expect((await t.api<{ task: ScheduleView | null }>(`/api/threads/${t.thread().id}/extras`)).body.task).toBeNull();
  });

  it('reads its last result the next time, and the conversation it stands in not', async () => {
    const { t, put, pass, lineIs, time } = await boot('2027-01-04T17:00:00Z');
    const lesson: ScheduledTask = { ...LESSON, rule: { every: 'day', at: '18:30' } };
    const { threadId } = (await put('lesson-1', { task: lesson, on: true, ceiling: CEILING })).body.task;
    t.h.script = () => `LESSON_${t.calls.length}`;
    pass(91 * MINUTE);
    await lineIs('lesson-1', 'ready');
    await t.finish((await t.start(threadId!, 'parallel', { content: 'MY_OWN_QUESTION', selectedAgents: ['claude'] })).id);
    pass(time.now + 24 * HOUR - time.now);
    const view = await lineIs('lesson-1', 'ready');
    expect(view.history).toHaveLength(2);
    const last = t.calls.at(-1)!;
    expect(last.prompt).toContain('LESSON_1');
    expect(last.prompt).toContain('Your result of Monday 4 January 2027');
    // What the owner wrote is a wish. The answer to it is no result of the task.
    expect(last.prompt).toContain('MY_OWN_QUESTION');
    expect(last.prompt).not.toContain('LESSON_2');
  });

  it('is tried once, and a second tap or the same request starts nothing', async () => {
    const { t, put, now, lineIs } = await boot();
    let goOn = () => {};
    t.h.before = () => new Promise<void>((resolve) => (goOn = resolve));
    await put('lesson-1', { task: LESSON, on: false, ceiling: CEILING });
    const first = await now('lesson-1', { id: 'tap-number-1' });
    expect(first).toMatchObject({ status: 200, body: { task: { state: 'off', history: [{ state: 'running' }] } } });
    await t.waitFor(() => t.calls.length === 1, 'the question');
    expect((await now('lesson-1', { id: 'tap-number-1' })).body.task.history).toHaveLength(1);
    expect(await now('lesson-1', { id: 'tap-number-2' })).toMatchObject({ status: 409, body: { error: { problem: 'still_working' } } });
    goOn();
    await lineIs('lesson-1', 'ready');
    expect(t.calls).toHaveLength(1);
  });

  it('is paused, goes on and is deleted, also when another device was faster', async () => {
    const { t, put, overview } = await boot();
    const save = { task: LESSON, on: true, ceiling: CEILING };
    const { task } = (await put('lesson-1', save)).body;
    expect((await put('lesson-1', save)).body.task).toEqual(task);
    const late = { ...save, task: { ...LESSON, question: 'French' } };
    expect(await put('lesson-1', { ...late, basedOn: 5 })).toMatchObject({ status: 409, body: { error: { problem: 'changed_elsewhere' } } });
    expect(await t.api('/api/schedules/pause', 'POST', {})).toMatchObject({ status: 200, body: { allPaused: true, tasks: [{ state: 'paused' }] } });
    expect(await t.api('/api/schedules/pause', 'POST', {})).toMatchObject({ status: 200, body: { allPaused: true } });
    expect(await t.api('/api/schedules/go-on', 'POST', {})).toMatchObject({ body: { allPaused: false, tasks: [{ state: 'on' }] } });
    for (let i = 0; i < 2; i++) expect(await t.api('/api/schedules/lesson-1', 'DELETE')).toEqual({ status: 200, body: { ok: true } });
    expect((await overview()).tasks).toEqual([]);
    // The conversation stays.
    expect(t.server.repo.getThread(task.threadId!)?.title).toBe('Learn a little');
    expect(await put('lesson-1', { ...late, basedOn: task.updatedAt })).toMatchObject({ status: 404, body: { error: { problem: 'gone' } } });
    expect((await t.api('/api/schedules/lesson-1/seen', 'POST', {})).status).toBe(200);
  });

  it('is told what should be different, and takes it back', async () => {
    const { t, put } = await boot();
    await put('lesson-1', { task: LESSON, on: true, ceiling: CEILING });
    const wish = (body: unknown) => t.api<{ task: ScheduleView } & Failure>('/api/schedules/lesson-1/wishes', 'POST', body);
    expect((await wish({ add: 'Only verbs' })).body.task.wishes).toEqual(['Only verbs']);
    expect((await wish({ remove: 'Only verbs' })).body.task.wishes).toEqual([]);
    for (const wrong of [{}, { add: ' ' }, { remove: -1 }, { add: 'x', remove: 0 }, null]) expect((await wish(wrong)).status).toBe(400);
  });
});

describe('what a device sends', () => {
  it('cannot give a task more than there is, and nothing beside it', async () => {
    const { t, put } = await boot();
    const task = { ...LESSON, changes: true, needs: [], ceiling: CEILING, wishes: ['OWN'], state: 'on' };
    const res = await put('lesson-1', { task, on: false, ceiling: { ...CEILING, other: WEB }, threadId: t.thread().id, wishes: ['OWN'], fromId: 'x' });
    expect(res.status).toBe(400);
    const { body } = await put('lesson-1', { task, on: true, ceiling: CEILING, threadId: t.thread().id, wishes: ['OWN'] });
    expect(body.task).toMatchObject({ wishes: [], fromId: null, task: LESSON });
    expect(body.task.threadId).not.toBe(t.thread().id);
    const stored = t.server.db.get<{ ceiling_json: string }>('SELECT ceiling_json FROM scheduled_tasks')!;
    expect(stored.ceiling_json).not.toMatch(/"changes":true/);
  });

  it('is refused in plain words when it cannot be a task', async () => {
    const { put, overview } = await boot();
    const unreadable = 'This task could not be read. Check it and save it again.';
    const says = async (task: object, id = 'lesson-1') => {
      const res = await put(id, { task: { ...LESSON, ...task }, on: true, ceiling: CEILING });
      expect(res.status).toBe(400);
      return res.body.error.message;
    };
    expect(await says({ title: ' ' })).toBe('Give it a name.');
    expect(await says({ zone: 'Moon/Crater' })).toBe('Your Mac does not know this time zone. Choose another one.');
    expect(await says({ rule: { every: 'day', at: '25:00' } })).toBe(unreadable);
    expect(await says({ rule: { every: 'week', days: [], at: '08:00' } })).toBe(unreadable);
    expect(await says({ rule: { every: 'once', date: '2027-02-30', at: '08:00' } })).toBe(unreadable);
    expect(await says({ rule: { every: 'minute' } })).toBe(unreadable);
    expect(await says({ usefulMinutes: 1 })).toBe(unreadable);
    expect(await says({ who: ['nobody'] })).toBe(unreadable);
    expect(await says({}, '..%2f')).toBe(unreadable);
    expect((await put('lesson-1', { task: LESSON })).status).toBe(400);
    expect((await overview()).tasks).toEqual([]);
  });

  it('is nothing about a task that is not there', async () => {
    const { t, now } = await boot();
    expect(await now('not-there', { id: 'tap-number-1' })).toMatchObject({ status: 404, body: { error: { problem: 'gone' } } });
    expect((await t.api('/api/schedules/not-there/wishes', 'POST', { add: 'x' })).status).toBe(404);
  });
});

describe('after a restart', () => {
  it('the task is still there, and a time that has gone by is made up for', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-schedules-')));
    try {
      const before = await boot('2027-01-04T06:00:00Z', { root });
      await before.put('briefing', { task: BRIEFING, on: true, ceiling: CEILING });
      before.pass(5 * MINUTE);
      await before.t.close();
      const after = await boot('2027-01-04T08:00:00Z', { root });
      expect((await after.overview()).tasks[0]!.history).toMatchObject([{ dueAt: Date.parse('2027-01-04T06:50:00Z') }]);
      after.pass(5 * MINUTE);
      expect(await after.lineIs('briefing', 'ready')).toMatchObject({ history: [{ why: expect.stringMatching(/^(off|not_running)$/), times: 1 }] });
    } finally {
      await closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('without a signed-in device', () => {
  const ROUTES = [
    ['GET', ''], ['POST', '/pause'], ['POST', '/go-on'], ['PUT', '/lesson-1'], ['DELETE', '/lesson-1'],
    ['POST', '/lesson-1/now'], ['POST', '/lesson-1/wishes'], ['POST', '/lesson-1/seen'],
  ] as const;

  type Server = Awaited<ReturnType<typeof startServer>>;

  async function withServer(look: (server: Server) => Promise<void>): Promise<void> {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-schedules-')));
    const server = await startServer({
      envOverrides: {
        HOST: '127.0.0.1', PORT: '0', AI_COLLAB_DATA_DIR: path.join(root, 'app/data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock', LOG_LEVEL: 'error', CAFFEINATE_MODE: 'off',
      },
      configOptions: { envFilePath: null, baseEnv: {} },
      skipPidLock: true, skipCaffeinate: true, skipStartupQr: true, skipSignalHandlers: true,
    });
    try {
      await look(server);
    } finally {
      await server.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('no task can be read, set up or changed, not even with the token of a shortcut', () =>
    withServer(async (server) => {
      const shortcut = 'b'.repeat(64);
      server.repo.createAutomationToken({ id: 'shortcut', label: 'Shortcut', tokenHash: sha256Hex(shortcut), scopes: ['shortcuts:ask'] });
      const gone = 'c'.repeat(64);
      server.repo.createSession({ id: 'tablet', tokenHash: sha256Hex(gone), deviceLabel: 'Tablet', expiresAt: Date.now() + HOUR });
      server.repo.revokeSession('tablet');
      const headers: Array<Record<string, string>> = [{}, { Authorization: `Bearer ${shortcut}` }, { Cookie: `ai_collab_session=${gone}` }];
      const body = JSON.stringify({ task: LESSON, on: true, ceiling: CEILING, id: 'tap-number-1', add: 'x' });
      for (const [method, route] of ROUTES) {
        for (const own of headers) {
          const init = { method, headers: { 'Content-Type': 'application/json', ...own }, body: method === 'GET' ? undefined : body };
          const { status } = await fetch(`${server.baseUrl}/api/schedules${route}`, init);
          expect([401, 403], `${method} ${route}`).toContain(status);
        }
      }
      expect(server.db.get('SELECT count(*) AS n FROM scheduled_tasks')).toEqual({ n: 0 });
    }));

  it('its tasks do not go on, and the list of devices says so before', () =>
    withServer(async (server) => {
      const [tablet, phone] = ['tablet', 'phone'].map((id) => {
        const token = id.padEnd(64, 'x');
        server.repo.createSession({ id, tokenHash: sha256Hex(token), deviceLabel: id, expiresAt: Date.now() + HOUR });
        const headers = { 'Content-Type': 'application/json', Origin: server.baseUrl, Cookie: `ai_collab_session=${token}` };
        return (route: string, method = 'GET', body?: object) =>
          fetch(`${server.baseUrl}${route}`, { method, headers, body: body && JSON.stringify(body) });
      });
      expect((await tablet!('/api/schedules/lesson-1', 'PUT', { task: LESSON, on: true, ceiling: CEILING })).status).toBe(200);
      const { sessions } = (await (await phone!('/api/auth/sessions')).json()) as { sessions: Array<{ id: string; tasks?: number }> };
      expect(Object.fromEntries(sessions.map(({ id, tasks }) => [id, tasks]))).toEqual({ tablet: 1, phone: undefined });
      await phone!('/api/auth/sessions/tablet', 'DELETE');
      // Each change looks at the clock first, and at who is still signed in.
      await phone!('/api/schedules/lesson-2', 'PUT', { task: LESSON, on: false, ceiling: CEILING });
      const { tasks } = (await (await phone!('/api/schedules')).json()) as SchedulesOverview;
      expect(tasks.find(({ id }) => id === 'lesson-1')).toMatchObject({ state: 'paused', why: 'device_signed_out' });
    }));

  it('its tasks go on when it is connected again after 30 days, and not after it was signed out', () =>
    withServer(async (server) => {
      const connect = async (cookie = '') => {
        const { pin } = createPairingOffer(server.repo, server.config);
        const headers = { 'Content-Type': 'application/json', Origin: server.baseUrl, Cookie: cookie };
        const res = await fetch(`${server.baseUrl}/api/auth/pair`, { method: 'POST', headers, body: JSON.stringify({ pin, deviceLabel: 'Phone' }) });
        const { sessionId } = (await res.json()) as { sessionId: string };
        return { sessionId, cookie: res.headers.get('set-cookie')!.split(';')[0]! };
      };
      const states = async (cookie: string) => {
        const res = await fetch(`${server.baseUrl}/api/schedules`, { headers: { Cookie: cookie } });
        return ((await res.json()) as SchedulesOverview).tasks.map(({ state, why }) => why ?? state);
      };
      const phone = await connect();
      const headers = { 'Content-Type': 'application/json', Origin: server.baseUrl, Cookie: phone.cookie };
      const body = JSON.stringify({ task: LESSON, on: true, ceiling: CEILING });
      expect((await fetch(`${server.baseUrl}/api/schedules/lesson-1`, { method: 'PUT', headers, body })).status).toBe(200);

      server.db.run('UPDATE sessions SET expires_at = 1 WHERE id = ?', phone.sessionId);
      server.schedules.check();
      const again = await connect(phone.cookie);
      expect(await states(again.cookie)).toEqual(['on']);
      server.repo.revokeSession(again.sessionId);
      server.schedules.check();
      expect(await states((await connect(again.cookie)).cookie)).toEqual(['device_signed_out']);
    }));
});
