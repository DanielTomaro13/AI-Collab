import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { nextTimes, type TimeRule } from '../src/shared/schedules.js';
import { hasOutsideAddress } from '../src/server/schedules/world.js';
import { ScheduleStore } from '../src/server/schedules/store.js';
import { BRIEFING, DAY, FakeMac, HOUR, LESSON, MINUTE, PHONE } from './schedule-harness.js';

/** What a task may use, what it waits for, and when it pauses by itself. */

const DONE = { text: 'Done.', takes: 20_000 };
const daily = (at: string): { rule: TimeRule } => ({ rule: { every: 'day', at } });

describe('before a task starts', () => {
  it('it waits for a connection while it is of use', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.isOffline = true;
    await mac.until('2027-01-04 08:00');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'offline' }]);
    mac.isOffline = false;
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready offline']);
    mac.isOffline = true;
    await mac.until('2027-01-05 11:51');
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 missed offline');
    expect(mac.told.at(-1)).toBe('Your 6:50 task did not run, because your Mac had no internet connection.');
  });

  it('knows which addresses are none to the outside', () => {
    const address = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false) => ({ en0: [{ address, family, internal } as os.NetworkInterfaceInfo] });
    for (const own of ['100.101.102.103', '169.254.3.4']) expect(hasOutsideAddress(address(own)), own).toBe(false);
    for (const own of ['fe80::1', 'fd7a:115c:a1e0::5']) expect(hasOutsideAddress(address(own, 'IPv6')), own).toBe(false);
    expect(hasOutsideAddress(address('127.0.0.1', 'IPv4', true))).toBe(false);
    expect(hasOutsideAddress({})).toBe(false);
    expect(hasOutsideAddress(address('192.168.1.20'))).toBe(true);
    expect(hasOutsideAddress(address('fd12:3456::1', 'IPv6'))).toBe(true);
  });

  it('it takes who has room, and waits when nobody has any', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const until = Date.parse('2027-01-04T09:52:00Z');
    const isAtLimit = { ready: false, circuitState: 'open_quota' as const, resetsAtMs: until };
    Object.assign(mac.health, { claude: isAtLimit, antigravity: isAtLimit, grok: isAtLimit });
    await mac.until('2027-01-04 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    Object.assign(mac.health, {
      codex: { ready: false, circuitState: 'open_auth' },
      claude: { ...isAtLimit, resetsAtMs: until + DAY },
      grok: { ready: false, circuitState: 'open_auth' },
      antigravity: { ready: false, authStatus: 'missing' },
    });
    await mac.until('2027-01-05 07:00');
    expect(mac.view(id).history[0]).toMatchObject({ state: 'waiting', why: 'limit', about: { agent: 'claude', until: until + DAY } });
    delete mac.health.claude;
    await mac.pass(5 * MINUTE);
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 ready limit');
    Object.assign(mac.health, { claude: { ready: false, circuitState: 'open_auth' } });
    await mac.until('2027-01-06 12:00');
    expect(mac.view(id).history[0]).toMatchObject({ state: 'missed', why: 'signed_out' });
    expect(mac.view(id).state).toBe('on');
  });

  it('it comes after the limit when everybody finds out about theirs only when asked', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const until = Date.parse('2027-01-04T09:52:00Z');
    const isAtLimit = { ready: false, circuitState: 'open_quota' as const, resetsAtMs: until };
    const pairs = [['grok', 'codex'], ['claude', 'antigravity']] as const;
    // Each time one agent is asked and then another, and both find out.
    mac.reply = () => {
      const pair = pairs[mac.plans.length - 1];
      if (!pair) return { text: 'Rain until noon.' };
      for (const agent of pair) mac.health[agent] = isAtLimit;
      return { state: 'gaps', why: 'limit', asked: 2 };
    };
    await mac.until('2027-01-04 09:51');
    expect(mac.plans).toHaveLength(2);
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'limit', about: { until } }]);
    for (const agent of pairs.flat()) delete mac.health[agent];
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready limit']);
  });

  it('it does not ask for ever when nobody says how long the limit lasts', async () => {
    const mac = new FakeMac();
    const id = mac.add({ usefulMinutes: 1080 });
    mac.reply = () => ({ state: 'gaps', why: 'limit' });
    await mac.until('2027-01-04 12:00');
    expect(mac.plans).toHaveLength(4);
    expect(mac.view(id)).toMatchObject({ state: 'on', history: [{ state: 'missed', why: 'limit' }] });
  });

  it('it leaves the last of a plan for the owner, unless they want it anyway', async () => {
    const mac = new FakeMac();
    const id = mac.add({ who: ['claude'] });
    const window = { key: 'five_hour', label: '5 hours', updatedAt: mac.now, resetsAtMs: mac.now + 3 * HOUR };
    mac.repo.upsertUsageWindow('claude', { ...window, utilization: 0.86 });
    await mac.until('2027-01-04 07:00');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'left_for_you' }]);
    const view = await mac.scheduler.doNow(id, { id: 'tap-anyway', anyway: true }, PHONE);
    expect(view.history).toMatchObject([{ state: 'running' }]);
    expect(mac.plans[0]!.plan.task).toMatchObject({ anyway: true, who: ['claude'] });
    await mac.pass(5 * MINUTE);
    // The limit has begun anew by now, and a reading without a share says nothing.
    mac.repo.upsertUsageWindow('claude', { ...window, utilization: null, resetsAtMs: mac.now + 2 * DAY });
    await mac.until('2027-01-05 07:00');
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 ready');
  });

  it('it waits for another answer in its conversation', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const { threadId } = mac.view(id);
    const { run } = mac.repo.createRun({ threadId: threadId!, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'running' });
    await mac.until('2027-01-04 07:00');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'busy' }]);
    mac.repo.updateRunStatus(run.id, 'completed');
    await mac.pass(3 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready busy']);
  });

  it('it waits as well when the owner asks something there just as it begins', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const { threadId } = mac.view(id);
    let asked: string | null = null;
    mac.justBefore = () => {
      asked ??= mac.repo.createRun({ threadId: threadId!, mode: 'parallel', quality: 'fast', selectedAgents: ['claude'], status: 'running' }).run.id;
    };
    await mac.until('2027-01-04 07:00');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'busy' }]);
    expect(mac.told).toEqual([]);
    mac.repo.updateRunStatus(asked!, 'completed');
    await mac.pass(3 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready busy']);
  });

  it('it never takes an agent that costs money, also when that is the only one left', async () => {
    const mac = new FakeMac();
    mac.transports.claude = 'api';
    const id = mac.add({ who: ['claude', 'grok'] });
    await mac.until('2027-01-04 07:00');
    expect(mac.plans[0]!.plan.task!.who).toEqual(['grok']);
    mac.transports.grok = 'api';
    await mac.until('2027-01-05 12:00');
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 missed nobody_ready');
    expect(() => mac.add({ who: ['claude'] })).toThrow('No agent is ready to answer.');
  });
});

describe('what a task may use', () => {
  it('is the lower of the screen and the limits, never grows by itself, and never holds changes to files', async () => {
    const mac = new FakeMac();
    mac.repo.setAccessLimit('grok', { web: false, files: true, changes: true });
    const id = mac.add();
    const web = { web: true, files: false, changes: false };
    const ceiling = () => new ScheduleStore(mac.db).task(id)!.ceiling;
    // Antigravity may search only when the owner has allowed it, and nobody has.
    expect(ceiling()).toEqual({ antigravity: { ...web, web: false }, claude: web, grok: { ...web, web: false }, codex: web });
    mac.repo.setAccessLimit('grok', { web: true, files: true, changes: true });
    await mac.until('2027-01-04 07:00');
    expect(mac.plans[0]!.plan.ceiling).toEqual(ceiling());
    expect(mac.plans[0]!.plan.task!.who).toEqual(['claude', 'codex']);
    // Only what was agreed before can go on without a look at the screen.
    const { task, updatedAt } = mac.view(id);
    const wider = { ...task, web: true, projectId: 'p' };
    expect(() => mac.scheduler.save(id, { task: wider, on: true, basedOn: updatedAt }, PHONE)).toThrow(/Look at what this task may do/);
  });

  it('pauses it when something it needs is switched off, and says that once', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    for (const agent of ['claude', 'grok', 'codex'] as const) mac.repo.setAccessLimit(agent, { web: false, files: true, changes: false });
    await mac.until('2027-01-05 08:00');
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'not_allowed', about: { need: 'web' }, nextDueAt: null });
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 missed not_allowed']);
    expect(mac.told).toEqual(['A scheduled task was paused. Tap to see why.']);
    expect(() => mac.scheduler.save(id, { task: BRIEFING, on: true, basedOn: mac.view(id).updatedAt }, PHONE)).toThrow(
      'This task needs web search, and it is switched off now.',
    );
  });

  it('counts the switch in its own conversation as well', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.repo.updateThread(mac.view(id).threadId!, { webAccess: false });
    await mac.until('2027-01-04 07:00');
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'not_allowed' });
  });

  it('is not switched on again by asking for it right now', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const threadId = mac.view(id).threadId!;
    mac.repo.updateThread(threadId, { webAccess: false });
    await mac.scheduler.doNow(id, { id: 'tap-now' }, PHONE);
    expect(mac.plans).toEqual([]);
    expect(mac.repo.getThread(threadId)!.webAccess).toBe(false);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'not_allowed', about: { need: 'web' } });
    // Going on is what the sheet says, and it says web search.
    const { task, updatedAt } = mac.view(id);
    mac.scheduler.save(id, { task, on: true, basedOn: updatedAt }, PHONE);
    expect(mac.repo.getThread(threadId)!.webAccess).toBe(true);
  });

  it('is not another folder than the one it was set up with', async () => {
    const dirs = [1, 2].map(() => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-folder-'))));
    try {
      const mac = new FakeMac();
      const [own, other] = dirs.map((dir, i) => mac.repo.createProject({ name: `Folder ${i}`, path: dir }).id);
      const id = mac.add({ ...LESSON, needs: ['folder'], projectId: own });
      mac.repo.updateThread(mac.view(id).threadId!, { workspaceId: other });
      await mac.until('2027-01-04 07:00');
      expect(mac.plans).toEqual([]);
      expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'not_allowed', about: { need: 'folder' } });
    } finally {
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pauses it when its folder is gone', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-folder-')));
    try {
      const mac = new FakeMac();
      const { id: projectId } = mac.repo.createProject({ name: 'Recipe box', path: dir });
      const id = mac.add({ ...LESSON, needs: ['folder'], projectId });
      expect(() => mac.add({ ...LESSON, needs: ['folder'] })).toThrow('This task needs its project folder, and it is switched off now.');
      await mac.until('2027-01-04 07:00');
      expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
      expect(mac.repo.getThread(mac.view(id).threadId!)).toMatchObject({ workspaceId: projectId, webAccess: false, changeFiles: false });
      fs.rmSync(dir, { recursive: true });
      await mac.until('2027-01-05 07:00');
      expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'folder_gone' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a task cannot run away', () => {
  it('ten at one minute run one after the other', async () => {
    const mac = new FakeMac();
    mac.reply = () => ({ text: 'Done.', takes: 100_000 });
    const ids = Array.from({ length: 10 }, (_, i) => mac.add({ ...LESSON, title: `Lesson ${i}` }));
    expect(() => mac.add()).toThrow('You can have 10 tasks switched on. Pause one first.');
    await mac.until('2027-01-04 08:00');
    for (const id of ids) expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    for (const [i, { at }] of mac.plans.entries()) if (i > 0) expect(at - mac.plans[i - 1]!.at).toBeGreaterThanOrEqual(100_000);
  });

  it('waits with the 31st question of a day, and counts what was really asked for', async () => {
    const mac = new FakeMac('2027-01-04T00:00:00Z');
    mac.reply = () => ({ ...DONE, asked: 6 });
    const first = Array.from({ length: 5 }, (_, i) => mac.add({ ...LESSON, title: `Lesson ${i}`, ...daily('01:00') }));
    const last = mac.add({ ...LESSON, ...daily('02:00'), usefulMinutes: 60 * 24 });
    await mac.until('2027-01-04 03:00');
    expect(first.map((id) => mac.view(id).history[0]!.state)).toEqual(Array(5).fill('ready'));
    expect(mac.scheduler.overview()).toMatchObject({ usedToday: 30, perDay: 30 });
    expect(mac.view(last).history).toMatchObject([{ state: 'waiting', why: 'daily_limit' }]);
    // A tap does not get around it either.
    const tried = await mac.scheduler.doNow(first[0]!, { id: 'tap-more' }, PHONE);
    expect(tried.history[0]).toMatchObject({ state: 'waiting', why: 'daily_limit' });
    await mac.sleepUntil('2027-01-05 01:00');
    await mac.pass(30 * MINUTE);
    expect(mac.view(last).history[0]).toMatchObject({ state: 'ready' });
  });

  it('counts everybody it would ask, and gives a task no more than what is left', async () => {
    const mac = new FakeMac('2027-01-04T00:00:00Z');
    mac.reply = () => ({ ...DONE, asked: 27 });
    mac.add({ ...LESSON, ...daily('01:00') });
    const everybody = { title: 'Write', agents: 'all' as const, who: 'any' as const, reads: 'conversation' as const, text: 'Write.' };
    const four = mac.add({ ...LESSON, ...daily('02:00'), steps: [everybody], usefulMinutes: 60 * 24 });
    const one = mac.add({ ...LESSON, ...daily('03:00') });
    await mac.until('2027-01-04 02:30');
    expect(mac.history(four)).toEqual(['2027-01-04 02:00 waiting daily_limit']);
    mac.reply = () => ({ state: 'gaps', why: 'daily_limit', asked: 3 });
    await mac.until('2027-01-04 03:30');
    expect(mac.plans.map(({ plan }) => plan.task!.questions)).toEqual([30, 3]);
    // It has done nothing wrong, and goes on when there is room again.
    expect(mac.history(one)).toEqual(['2027-01-04 03:00 waiting daily_limit']);
  });

  it('pauses after three failures in a row, once', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const failed = { state: 'gaps' as const, why: 'agent_failed' as const };
    mac.reply = () => failed;
    await mac.runNext(id);
    await mac.runNext(id);
    mac.reply = () => DONE;
    await mac.runNext(id);
    mac.reply = () => failed;
    await mac.runNext(id);
    await mac.runNext(id);
    expect(mac.view(id).state).toBe('on');
    await mac.runNext(id);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'failed_3', about: { last: 'agent_failed', agent: 'claude' } });
    expect(mac.history(id)).toHaveLength(6);
    expect(mac.told.filter((body) => /paused/.test(body))).toHaveLength(1);
    expect(mac.told.filter((body) => /because no agent answered/.test(body))).toHaveLength(4);
    mac.scheduler.save(id, { task: mac.view(id).task, on: true, basedOn: mac.view(id).updatedAt }, PHONE);
    await mac.runNext(id);
    expect(mac.view(id).state).toBe('on');
  });

  it('waits when an answer failed because of the connection', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.finds = false;
    mac.reply = () => ({ state: 'gaps', why: 'agent_failed' });
    await mac.until('2027-01-04 07:30');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'offline' }]);
    expect(mac.plans).toHaveLength(1);
    mac.finds = true;
    mac.reply = () => DONE;
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready offline']);
    expect(new ScheduleStore(mac.db).task(id)!.failures).toBe(0);
  });

  it('pauses after ten results that nobody opened, and begins to count anew after that', async () => {
    const mac = new FakeMac();
    mac.reply = () => DONE;
    const id = mac.add();
    for (let day = 0; day < 3; day++) await mac.runNext(id);
    mac.repo.markRead(mac.view(id).threadId!);
    for (let day = 0; day < 9; day++) await mac.runNext(id);
    expect(mac.view(id).state).toBe('on');
    await mac.runNext(id);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'not_read' });
    mac.scheduler.save(id, { task: mac.view(id).task, on: true, basedOn: mac.view(id).updatedAt }, PHONE);
    await mac.runNext(id);
    expect(mac.history(id)).toHaveLength(14);
    expect(mac.view(id).state).toBe('on');
    expect(mac.told.filter((body) => /paused/.test(body))).toHaveLength(1);
  });

  it('goes on after the owner has stopped an answer', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    mac.stop(mac.workflows[0]!.id);
    await mac.look();
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 failed stopped']);
    expect(mac.told).toEqual([]);
    expect(new ScheduleStore(mac.db).task(id)!.failures).toBe(0);
    expect(mac.view(id).state).toBe('on');
  });
});

describe('a result', () => {
  it('with nothing new is not told, and leaves the conversation as read as it was', async () => {
    const mac = new FakeMac();
    const id = mac.add({ tell: 'news' });
    const unread = () => mac.repo.listThreadSummaries()[0]!.unreadCount;
    mac.reply = () => ({ text: '**NOTHING NEW**' });
    await mac.until('2027-01-04 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 nothing_new']);
    expect([mac.told, unread()]).toEqual([[], 0]);
    mac.reply = () => ({ text: 'The tickets are on sale.' });
    await mac.until('2027-01-05 07:00');
    expect(mac.told).toEqual(['Your 6:50 task is ready.']);
    expect(mac.scheduler.overview().news).toMatchObject([{ taskId: id, title: 'Morning briefing', state: 'ready' }]);
    const before = unread();
    expect(before).toBeGreaterThan(0);
    mac.reply = () => ({ text: 'NOTHING NEW' });
    await mac.until('2027-01-06 07:00');
    expect(unread()).toBeGreaterThan(before);
    expect(mac.told).toHaveLength(1);
  });

  it('is news until its conversation was opened, and a missed one until it was seen', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 07:00');
    const news = () => mac.scheduler.overview().news;
    expect(news()).toHaveLength(1);
    mac.repo.markRead(mac.view(id).threadId!);
    expect(news()).toEqual([]);
    await mac.sleepUntil('2027-01-05 13:00');
    expect(news()).toMatchObject([{ state: 'missed', why: 'asleep' }]);
    mac.scheduler.seen(id);
    expect(news()).toEqual([]);
  });

  it('can be done once more after it did not work, and that is not why it came late', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.reply = () => ({ state: 'gaps', why: 'agent_failed' });
    await mac.until('2027-01-04 08:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 failed agent_failed']);
    mac.reply = () => ({ text: 'Rain until noon.' });
    await mac.scheduler.doNow(id, { id: 'tap-again', dueAt: mac.view(id).history[0]!.dueAt }, PHONE);
    await mac.pass(3 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
  });

  it('can be made up for after it was missed', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.sleepUntil('2027-01-06 13:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 to 2027-01-06 06:50 (3) missed asleep']);
    const { lastDueAt } = mac.view(id).history[0]!;
    const view = await mac.scheduler.doNow(id, { id: 'tap-late', dueAt: lastDueAt }, PHONE);
    expect(view.history[0]).toMatchObject({ dueAt: lastDueAt, state: 'running' });
    // The same tap again starts nothing, and another one has to wait.
    await mac.scheduler.doNow(id, { id: 'tap-late', dueAt: lastDueAt }, PHONE);
    await expect(mac.scheduler.doNow(id, { id: 'tap-again' }, PHONE)).rejects.toThrow('Morning briefing is still at work here.');
    await mac.pass(5 * MINUTE);
    await mac.scheduler.doNow(id, { id: 'tap-late', dueAt: lastDueAt }, PHONE);
    expect(mac.plans).toHaveLength(1);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 to 2027-01-05 06:50 (2) missed asleep', '2027-01-06 06:50 ready asleep']);
    expect(mac.plans[0]!.plan.steps[0]!.text).toContain('This is for Wednesday 6 January 2027, 6:50. It is 13:00 now.');
  });
});

describe('a long life', () => {
  it('goes on in a new conversation after 90 results, with the same choices', async () => {
    const mac = new FakeMac('2027-01-04T05:00:00Z');
    mac.reply = () => DONE;
    const id = mac.add();
    const first = mac.view(id).threadId!;
    mac.db.run('UPDATE threads SET library_json = ? WHERE id = ?', '{"role":{"id":"editor"}}', first);
    for (let day = 0; day < 91; day++) {
      await mac.runNext(id);
      mac.repo.markRead(mac.view(id).threadId!);
    }
    const second = mac.view(id).threadId!;
    expect(second).not.toBe(first);
    expect(mac.repo.getThread(first)).toMatchObject({ title: 'Morning briefing until 4 April', archived: true });
    expect(mac.repo.getThread(second)).toMatchObject({ title: 'Morning briefing', archived: false, webAccess: true });
    expect(mac.db.get('SELECT library_json FROM threads WHERE id = ?', second)).toEqual({ library_json: '{"role":{"id":"editor"}}' });
    expect(mac.plans.at(-1)!.plan.task!.before).toHaveLength(1);
    expect(mac.view(id)).toMatchObject({ state: 'on' });
    expect(mac.view(id).history).toHaveLength(91);
    for (let day = 0; day < 12; day++) await mac.sleep(DAY);
    expect(mac.view(id).history.length).toBeLessThanOrEqual(100);
  }, 30_000);

  it('has every time in its history exactly once, whatever happens to the Mac', async () => {
    const rules: [TimeRule, number][] = [
      [{ every: 'day', at: '07:10' }, 240],
      [{ every: 'week', days: [1, 2, 3, 4, 5], at: '07:10' }, 240],
      [{ every: 'day', at: '02:30' }, 600],
      [{ every: 'week', days: [7], at: '17:20' }, 1440],
      [{ every: 'month', day: 'last', at: '09:00' }, 4320],
    ];
    const zones = ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata'];
    for (let seed = 1; seed <= 8; seed++) {
      const random = seeded(seed);
      const mac = new FakeMac(`2027-${seed % 2 ? '03-20' : '10-20'}T10:00:00Z`);
      const begin = mac.now;
      const tasks = rules.map(([rule, usefulMinutes], i) => {
        const zone = zones[(seed + i) % zones.length]!;
        return { rule, zone, id: mac.add({ ...LESSON, rule, zone, usefulMinutes }) };
      });
      mac.reply = () => ({ text: 'Done.', takes: (1 + random() * 12) * MINUTE });
      for (let step = 0; step < 50; step++) {
        const what = random();
        if (what < 0.35) await mac.sleep(random() ** 2 * 5 * DAY);
        else if (what < 0.5) await mac.restart(random() * 6 * HOUR, { isOff: random() < 0.5 });
        else if (what < 0.6) mac.isOffline = !mac.isOffline;
        else await mac.pass(random() * HOUR);
        for (const { id } of tasks) mac.repo.markRead(mac.view(id).threadId!);
      }
      mac.isOffline = false;
      await mac.pass(2 * HOUR);
      for (const { id, rule, zone } of tasks) {
        const planned: number[] = [];
        for (let [at] = nextTimes(rule, zone, begin, 1); at !== undefined && at <= mac.now; [at] = nextTimes(rule, zone, at, 1)) planned.push(at);
        const lines = mac.view(id).history;
        expect(lines.reduce((sum, { times }) => sum + times, 0), `life ${seed}`).toBe(planned.length);
        for (const { dueAt, lastDueAt } of lines) expect(planned).toEqual(expect.arrayContaining([dueAt, lastDueAt]));
        for (const line of new ScheduleStore(mac.db).lines(id)) expect(line.starts).toBeLessThanOrEqual(3);
      }
      mac.scheduler.stop();
    }
  }, 60_000);
});

/** The same numbers for the same seed. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
