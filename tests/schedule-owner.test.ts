import { describe, expect, it } from 'vitest';
import type { ScheduledTask } from '../src/shared/schedules.js';
import type { WorkflowStep } from '../src/shared/workflows.js';
import { ScheduleStore } from '../src/server/schedules/store.js';
import { BRIEFING, DAY, FakeMac, LESSON, MINUTE, PHONE } from './schedule-harness.js';

/** What the owner does with tasks, on more than one device, and what a task knows when it begins. */

const WEB = { claude: { web: true, files: false, changes: false } };

describe('a task that the owner sets up', () => {
  it('is saved once, however often the same request comes', () => {
    const mac = new FakeMac();
    const save = (more: object = {}) => mac.scheduler.save('task-one', { task: BRIEFING, on: true, ceiling: WEB, from: 'morning-briefing', ...more }, PHONE);
    const first = save();
    expect(first).toMatchObject({ id: 'task-one', fromId: 'morning-briefing', state: 'on', why: null, onDevice: 'Phone', wishes: [] });
    expect(save()).toEqual(first);
    expect(mac.repo.listThreads()).toHaveLength(1);
    expect(mac.repo.getThread(first.threadId!)).toMatchObject({ title: 'Morning briefing', webAccess: true, changeFiles: false });
  });

  it('is not written over by a device that shows an older version', () => {
    const mac = new FakeMac();
    const id = mac.add();
    const { updatedAt } = mac.view(id);
    const change = (question: string, basedOn?: number) => () =>
      mac.scheduler.save(id, { task: { ...BRIEFING, question }, on: true, ceiling: WEB, basedOn }, PHONE);
    const changed = change('Only the weather', updatedAt)();
    expect(changed.updatedAt).toBeGreaterThan(updatedAt);
    expect(change('Only cycling', updatedAt)).toThrow('This was changed on another device a moment ago. Here is the newer version.');
    expect(change('Only cycling')).toThrow(/another device/);
    expect(mac.view(id).task.question).toBe('Only the weather');
    mac.scheduler.remove(id);
    expect(change('Only cycling', changed.updatedAt)).toThrow('This is not in your library any more.');
  });

  it('is paused and goes on, with nothing written down for the time between', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const switchTo = (on: boolean) => mac.scheduler.save(id, { task: BRIEFING, on, basedOn: mac.view(id).updatedAt }, PHONE);
    expect(switchTo(false)).toMatchObject({ state: 'paused', why: 'paused_by_you', nextDueAt: null });
    expect(mac.timers).toBe(0);
    await mac.pass(3 * DAY);
    expect(switchTo(true)).toMatchObject({ state: 'on', why: null, history: [] });
    expect(mac.wall(mac.view(id).nextDueAt!)).toBe('2027-01-07 06:50');
    expect(mac.told).toEqual([]);
  });

  it('is paused with all others, and one that was paused before does not go on with them', async () => {
    const mac = new FakeMac();
    const [first, second, third] = [mac.add(), mac.add(LESSON), mac.add({ title: 'Paused before' })] as [string, string, string];
    mac.scheduler.save(third, { task: mac.view(third).task, on: false, basedOn: mac.view(third).updatedAt }, PHONE);
    mac.scheduler.pauseAll();
    expect(mac.scheduler.overview()).toMatchObject({ allPaused: true });
    expect([first, second].map((id) => mac.view(id))).toMatchObject([
      { state: 'paused', why: 'paused_by_you', nextDueAt: null },
      { state: 'paused', why: 'paused_by_you', nextDueAt: null },
    ]);
    await mac.pass(2 * DAY);
    mac.scheduler.goOnWithAll();
    expect([first, second, third].map((id) => mac.view(id).state)).toEqual(['on', 'on', 'paused']);
    expect(mac.history(first)).toEqual([]);
    // Only one of them goes on: the others stay paused, each by itself.
    mac.scheduler.pauseAll();
    mac.scheduler.save(second, { task: mac.view(second).task, on: true, basedOn: mac.view(second).updatedAt }, PHONE);
    expect(mac.scheduler.overview().allPaused).toBe(false);
    expect([first, second].map((id) => mac.view(id).state)).toEqual(['paused', 'on']);
  });

  it('can be tried before it is switched on, with what stood on the screen', async () => {
    const mac = new FakeMac();
    const id = mac.add({}, 'try-first', false);
    expect(mac.view(id)).toMatchObject({ state: 'off', threadId: null });
    const view = await mac.scheduler.doNow(id, { id: 'tap-try' }, PHONE);
    expect(view.history).toMatchObject([{ state: 'running' }]);
    await mac.pass(5 * MINUTE);
    expect(mac.view(id)).toMatchObject({ state: 'off', history: [{ state: 'ready' }] });
    expect(mac.timers).toBe(0);
    const on = mac.scheduler.save(id, { task: BRIEFING, on: true, basedOn: view.updatedAt }, PHONE);
    expect(on).toMatchObject({ state: 'on', threadId: view.threadId });
    expect(mac.plans[0]!.plan.ceiling.claude).toEqual({ web: true, files: false, changes: false });
  });

  it('can be called off while it waits, also when it is meant for once', async () => {
    const mac = new FakeMac();
    const id = mac.add({ ...LESSON, rule: { every: 'once', date: '2027-01-04', at: '08:00' } });
    mac.isOffline = true;
    await mac.until('2027-01-04 08:10');
    const { task, state, updatedAt } = mac.view(id);
    expect(state).toBe('on');
    mac.scheduler.save(id, { task, on: false, basedOn: updatedAt }, PHONE);
    mac.isOffline = false;
    await mac.pass(5 * MINUTE);
    expect(mac.plans).toEqual([]);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'paused_by_you' });
    expect(mac.timers).toBe(0);
  });

  it('says in words what it cannot do', () => {
    const mac = new FakeMac();
    const save = (task: Partial<ScheduledTask>, id = 'task-new') => () =>
      mac.scheduler.save(id, { task: { ...LESSON, ...task }, on: true, ceiling: WEB }, PHONE);
    expect(save({ rule: { every: 'once', date: '2027-01-01', at: '08:00' } })).toThrow('This time is over. Choose another one.');
    expect(save({ question: 'x'.repeat(4_001) })).toThrow('This text is too long. 4,000 characters are possible.');
    const step: WorkflowStep = { title: 'Write', agents: 1, who: 'any', reads: 'conversation', text: 'Write it.' };
    expect(save({ steps: [step, { ...step, who: { same: 2 } }] })).toThrow('A step can only read steps before it.');
    expect(save({ steps: Array.from({ length: 6 }, () => ({ ...step, agents: 4 })) })).toThrow(/A workflow can ask for 12 answers/);
    expect(save({ steps: [step, { ...step, text: 'x'.repeat(5_001) }] })).toThrow('This text is too long. 5,000 characters are possible.');
    expect(save({ projectId: 'none' })).toThrow('This folder is not there any more. Choose another one.');
    expect(save({ needs: ['connection:calendar'] })).toThrow('This task needs a connection, and it is switched off now.');
    expect(save({ question: `My key is sk-ant-api03-${'a1B2'.repeat(20)}` })).toThrow();
    expect(mac.scheduler.overview().tasks).toEqual([]);
    expect(() => mac.scheduler.save('task-new', { task: LESSON, on: true }, PHONE)).toThrow(/Look at what this task may do/);
    for (let i = 0; i < 20; i++) mac.add({ ...LESSON, title: `Lesson ${i}` }, `task-${i}-kept`, false);
    expect(save({})).toThrow('You can keep 20 tasks. Delete one you do not need any more.');
  });
});

describe('a task whose device or conversation is gone', () => {
  const session = (mac: FakeMac, id: string) =>
    mac.repo.createSession({ id, tokenHash: `hash-${id}`, deviceLabel: 'Tablet', expiresAt: mac.now + 30 * DAY });

  it('pauses when the device that switched it on is signed out, and not when another one is', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    session(mac, 'phone');
    const id = 'task-tablet';
    mac.scheduler.save(id, { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'tablet', label: 'Tablet' });
    mac.repo.revokeSession('phone');
    await mac.pass(MINUTE);
    expect(mac.view(id).state).toBe('on');
    mac.repo.revokeSession('tablet');
    await mac.pass(MINUTE);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'device_signed_out' });
    expect(mac.told).toEqual(['A scheduled task was paused. Tap to see why.']);
  });

  it('does not go on in the middle either', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    session(mac, 'phone');
    mac.reply = () => ({ takes: 30 * MINUTE });
    mac.scheduler.save('task-tablet', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'tablet', label: 'Tablet' });
    await mac.scheduler.doNow('task-tablet', { id: 'tap-phone' }, { sessionId: 'phone', label: 'Phone' });
    // This time belongs to the phone, so it stays when only the task is paused.
    mac.repo.revokeSession('tablet');
    await mac.pass(MINUTE);
    expect(mac.view('task-tablet')).toMatchObject({ state: 'paused', history: [{ state: 'running' }] });
    mac.repo.revokeSession('phone');
    await mac.pass(MINUTE);
    expect(mac.workflows).toMatchObject([{ state: 'stopped' }]);
    expect(mac.view('task-tablet')).toMatchObject({
      state: 'paused',
      why: 'device_signed_out',
      history: [{ state: 'failed', why: 'device_signed_out' }],
    });
  });

  it('goes with the device that said last what should be different', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    session(mac, 'phone');
    mac.scheduler.save('task-tablet', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'tablet', label: 'Tablet' });
    mac.scheduler.wish('task-tablet', { add: 'Shorter' }, { sessionId: 'phone', label: 'Phone' });
    mac.repo.revokeSession('tablet');
    await mac.pass(MINUTE);
    expect(mac.view('task-tablet')).toMatchObject({ state: 'on', onDevice: 'Phone' });
  });

  it('goes on when that device is connected again after its time was up, and only what paused because of that', async () => {
    const mac = new FakeMac();
    session(mac, 'phone');
    const phone = { sessionId: 'phone', label: 'Phone' };
    for (const id of ['stays-on', 'by-owner', 'put-away']) mac.scheduler.save(id, { task: LESSON, on: true, ceiling: WEB }, phone);
    mac.scheduler.save('by-owner', { task: LESSON, on: false, basedOn: mac.view('by-owner').updatedAt }, phone);
    mac.repo.updateThread(mac.view('put-away').threadId!, { archived: true });
    await mac.sleep(30 * DAY);
    const whys = () => ['stays-on', 'by-owner', 'put-away'].map((id) => mac.view(id).why);
    expect(whys()).toEqual(['device_signed_out', 'paused_by_you', 'conversation_gone']);
    expect(mac.told).toEqual(['2 of your tasks were paused. Tap to see why.']);

    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    expect(whys()).toEqual([null, 'paused_by_you', 'conversation_gone']);
    expect(mac.view('stays-on')).toMatchObject({ state: 'on', nextDueAt: expect.any(Number) });
    await mac.pass(DAY);
    expect(mac.plans.at(-1)?.plan.task?.id).toBe('stays-on');
    mac.repo.revokeSession('phone-again');
    await mac.pass(MINUTE);
    expect(whys()[0]).toBe('device_signed_out');
  });

  it('does not switch on what the owner switched off in its conversation when its device is connected again', async () => {
    const mac = new FakeMac();
    session(mac, 'phone');
    mac.scheduler.save('task-phone', { task: BRIEFING, on: true, ceiling: WEB }, { sessionId: 'phone', label: 'Phone' });
    const threadId = mac.view('task-phone').threadId!;
    expect(mac.repo.getThread(threadId)?.webAccess).toBe(true);
    mac.repo.updateThread(threadId, { webAccess: false });
    await mac.sleep(30 * DAY);
    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    expect(mac.view('task-phone')).toMatchObject({ state: 'on', why: null });
    expect(mac.repo.getThread(threadId)?.webAccess).toBe(false);
  });

  it('stays paused with all others when its device is connected again', async () => {
    const mac = new FakeMac();
    session(mac, 'phone');
    mac.scheduler.save('task-phone', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'phone', label: 'Phone' });
    await mac.sleep(31 * DAY);
    mac.scheduler.pauseAll();
    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    expect(mac.scheduler.overview()).toMatchObject({ allPaused: true, tasks: [{ state: 'paused', why: 'paused_by_you', nextDueAt: null }] });
    mac.scheduler.goOnWithAll();
    await mac.pass(MINUTE);
    expect(mac.view('task-phone')).toMatchObject({ state: 'on', nextDueAt: expect.any(Number) });
  });

  it.each(['archived', 'deleted'])('stays paused when its conversation was %s before its device is connected again', async (how) => {
    const mac = new FakeMac();
    session(mac, 'phone');
    mac.scheduler.save('task-phone', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'phone', label: 'Phone' });
    await mac.sleep(30 * DAY);
    const threadId = mac.view('task-phone').threadId!;
    if (how === 'archived') mac.repo.archiveThread(threadId, true);
    else mac.repo.deleteThread(threadId);
    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    expect(mac.view('task-phone')).toMatchObject({ state: 'paused', why: 'conversation_gone', nextDueAt: null });
    expect(mac.repo.listThreads()).toEqual([]);
    expect(mac.scheduler.overview().news).toMatchObject([{ taskId: 'task-phone', state: 'paused', why: 'conversation_gone' }]);
  });

  it('leaves no more tasks on than there can be when its device is connected again', async () => {
    const mac = new FakeMac();
    session(mac, 'phone');
    mac.scheduler.save('task-phone', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'phone', label: 'Phone' });
    await mac.sleep(30 * DAY);
    for (let i = 0; i < 10; i++) mac.add({ title: `Another ${i}` });
    mac.scheduler.pauseAll();
    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    mac.scheduler.goOnWithAll();
    expect(mac.scheduler.overview().tasks.filter(({ state }) => state === 'on')).toHaveLength(10);
    expect(mac.view('task-phone')).toMatchObject({ state: 'paused', why: 'device_signed_out' });
  });

  it('never keeps the owner from connecting a device, also when something is wrong with a task', () => {
    const mac = new FakeMac();
    session(mac, 'phone');
    mac.scheduler.save('task-phone', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'phone', label: 'Phone' });
    mac.db.run(`UPDATE scheduled_tasks SET next_due_at = 1, task_json = json_set(task_json, '$.zone', 'Not/AZone')`);
    expect(() => mac.scheduler.check()).toThrow();
    session(mac, 'phone-again');
    mac.scheduler.signedInAgain('phone', { sessionId: 'phone-again', label: 'Phone' });
    expect(mac.warnings).toEqual([expect.stringContaining('schedule_problem')]);
  });

  it('stays on when only the device that asked for one time is signed out', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    session(mac, 'phone');
    mac.scheduler.save('task-tablet', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'tablet', label: 'Tablet' });
    mac.isOffline = true;
    await mac.scheduler.doNow('task-tablet', { id: 'tap-phone' }, { sessionId: 'phone', label: 'Phone' });
    mac.repo.revokeSession('phone');
    mac.isOffline = false;
    await mac.pass(5 * MINUTE);
    expect(mac.plans).toEqual([]);
    expect(mac.view('task-tablet')).toMatchObject({ state: 'on', history: [{ state: 'missed', why: 'device_signed_out' }] });
  });

  it('is news until the owner has seen why, or has switched it on again', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    mac.scheduler.save('task-tablet', { task: LESSON, on: true, ceiling: WEB }, { sessionId: 'tablet', label: 'Tablet' });
    const id = mac.add();
    expect(mac.scheduler.countOf('tablet')).toBe(1);
    mac.repo.revokeSession('tablet');
    mac.repo.deleteThread(mac.view(id).threadId!);
    await mac.pass(MINUTE);
    expect(mac.scheduler.countOf('tablet')).toBe(0);
    const news = () => mac.scheduler.overview().news.map(({ taskId, state, why }) => ({ taskId, state, why }));
    const signedOut = { taskId: 'task-tablet', state: 'paused', why: 'device_signed_out' };
    expect(news()).toEqual(expect.arrayContaining([signedOut, { taskId: id, state: 'paused', why: 'conversation_gone' }]));
    mac.scheduler.save(id, { task: BRIEFING, on: true, basedOn: mac.view(id).updatedAt }, PHONE);
    expect(news()).toEqual([signedOut]);
    mac.scheduler.seen('task-tablet');
    expect(news()).toEqual([]);
  });

  it.each(['one', 'all'])('does not do later what the owner had asked for before pausing %s', async (which) => {
    const mac = new FakeMac();
    const id = mac.add();
    const tried = mac.add(LESSON, 'only-tried', false);
    mac.isOffline = true;
    for (const one of [id, tried]) await mac.scheduler.doNow(one, { id: `tap-${one}` }, PHONE);
    if (which === 'all') mac.scheduler.pauseAll();
    else mac.scheduler.save(id, { task: BRIEFING, on: false, basedOn: mac.view(id).updatedAt }, PHONE);
    mac.isOffline = false;
    await mac.pass(10 * MINUTE);
    expect(mac.view(id).history).toMatchObject([{ state: 'missed', why: 'offline' }]);
    expect(mac.plans.map(({ plan }) => plan.title)).toEqual(which === 'all' ? [] : ['Learn a little']);
  });

  it('is no news when the owner pauses it while it waits', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.isOffline = true;
    await mac.until('2027-01-04 07:00');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'offline' }]);
    mac.scheduler.save(id, { task: BRIEFING, on: false, basedOn: mac.view(id).updatedAt }, PHONE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 missed offline']);
    expect(mac.scheduler.overview().news).toEqual([]);
  });

  it('does not begin a try that waited when its device has been signed out since', async () => {
    const mac = new FakeMac();
    session(mac, 'tablet');
    const id = mac.add(LESSON, 'try-later', false);
    mac.isOffline = true;
    await mac.scheduler.doNow(id, { id: 'tap-later' }, { sessionId: 'tablet', label: 'Tablet' });
    mac.repo.revokeSession('tablet');
    mac.isOffline = false;
    await mac.pass(5 * MINUTE);
    expect(mac.plans).toEqual([]);
    expect(mac.view(id)).toMatchObject({ state: 'off', history: [{ state: 'missed' }] });
  });

  it('that was meant for once does not come to a conversation that was put away meanwhile', async () => {
    const mac = new FakeMac();
    const id = mac.add({ ...LESSON, rule: { every: 'once', date: '2027-01-04', at: '08:00' } });
    mac.isOffline = true;
    await mac.until('2027-01-04 08:10');
    expect(mac.history(id)).toEqual(['2027-01-04 08:00 waiting offline']);
    mac.repo.archiveThread(mac.view(id).threadId!, true);
    mac.isOffline = false;
    await mac.pass(5 * MINUTE);
    expect(mac.plans).toEqual([]);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'conversation_gone' });
    expect(mac.history(id)).toEqual(['2027-01-04 08:00 missed offline']);
  });

  it.each(['archived', 'deleted'])('pauses when its conversation is %s, and gets a new one when it goes on', async (how) => {
    const mac = new FakeMac();
    const id = mac.add();
    const { threadId } = mac.view(id);
    if (how === 'archived') mac.repo.archiveThread(threadId!, true);
    else mac.repo.deleteThread(threadId!);
    await mac.pass(MINUTE);
    expect(mac.view(id)).toMatchObject({ state: 'paused', why: 'conversation_gone' });
    expect(mac.pushes).toEqual([{ threadId: how === 'archived' ? threadId : null, body: 'A scheduled task was paused. Tap to see why.' }]);
    const { task, updatedAt } = mac.view(id);
    const on = mac.scheduler.save(id, { task, on: true, basedOn: updatedAt }, PHONE);
    expect(on.threadId).not.toBe(threadId);
    await mac.until('2027-01-04 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
  });

  it('is not held up by a conversation that was deleted in the middle', async () => {
    const mac = new FakeMac();
    const [id, other] = [mac.add(), mac.add(LESSON)];
    await mac.until('2027-01-04 06:50');
    const running = [id, other].find((one) => mac.view(one).history[0]!.state === 'running')!;
    mac.repo.deleteThread(mac.view(running).threadId!);
    await mac.pass(5 * MINUTE);
    expect(mac.view(running)).toMatchObject({ state: 'paused', why: 'conversation_gone' });
    expect(mac.history(running === id ? other : id)).toEqual(['2027-01-04 06:50 ready']);
  });
});

describe('what a task knows when it begins', () => {
  it('is its question, the day, its last results, and nothing of another task', async () => {
    const mac = new FakeMac();
    const id = mac.add({ ...LESSON, remembers: 2 });
    const plan = () => mac.plans.at(-1)!.plan;
    mac.reply = () => ({ text: `**Lesson ${mac.plans.length}: Asking for the bill**\n\nLa cuenta, por favor.` });
    await mac.runNext(id);
    expect(plan()).toMatchObject({
      title: 'Learn a little',
      question: 'Spanish for a holiday in May',
      note: '',
      task: { id, dueAt: mac.view(id).history[0]!.dueAt, before: [], zone: 'Europe/London' },
    });
    expect(plan().steps).toHaveLength(1);
    expect(plan().steps[0]!.text).toBe(
      'Give the user the next small lesson.\n\n' +
        'This is for Monday 4 January 2027, 6:50. It is 6:50 now.\n\n' +
        'This is the first time, so there are no results of yours yet.',
    );
    for (let day = 0; day < 3; day++) await mac.runNext(id);
    const runIds = mac.view(id).history.toReversed().map(({ runId }) => runId!);
    expect(plan().task!.before).toEqual([
      { runId: runIds[1], title: 'Your result of Tuesday 5 January 2027' },
      { runId: runIds[2], title: 'Your result of Wednesday 6 January 2027' },
    ]);
    expect(plan().task!.more).toEqual([{ title: 'The first lines of your older results, oldest first', text: 'Lesson 1: Asking for the bill' }]);
    expect(plan().steps[0]!.text).not.toContain('first time');
  });

  it('is what the owner wrote below the last result, as a wish and not as an order', async () => {
    const mac = new FakeMac();
    const id = mac.add({ tell: 'news' });
    const threadId = mac.view(id).threadId!;
    const say = (content: string) => mac.repo.createMessage({ threadId, role: 'user', kind: 'prompt', content, status: 'completed' });
    await mac.runNext(id);
    await mac.pass(MINUTE);
    say('Is the race on Sunday?');
    await mac.pass(MINUTE);
    // Another agent was asked for the same.
    say(BRIEFING.question);
    say('No football, please.');
    mac.reply = () => ({ text: 'NOTHING NEW' });
    await mac.runNext(id);
    const said = { title: 'What the user wrote below your last result. It is a wish for the next results.', text: 'Is the race on Sunday?\n\nNo football, please.' };
    expect(mac.plans.at(-1)!.plan.task!.more).toEqual([said]);
    expect(mac.plans.at(-1)!.plan.steps[0]!.text).toMatch(/If there is nothing to report by these rules, write only NOTHING NEW\.$/);
    // A time without news does not push out the last result, nor what was said about it.
    await mac.runNext(id);
    const [, , first] = mac.view(id).history;
    expect(mac.plans.at(-1)!.plan.task).toMatchObject({ more: [said], before: [{ runId: first!.runId }] });
    say('x'.repeat(5_000));
    await mac.runNext(id);
    expect(mac.plans.at(-1)!.plan.task!.more![0]!.text).toHaveLength(2_000);
  });

  it('is what should be different from now on, until the owner takes it back', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const wish = (change: { add: string } | { remove: string }) => mac.scheduler.wish(id, change, PHONE).wishes;
    expect(wish({ add: '  no football\n' })).toEqual(['no football']);
    expect(wish({ add: 'no football' })).toEqual(['no football']);
    expect(wish({ add: 'the weather for Friday as well' })).toHaveLength(2);
    await mac.runNext(id);
    const { text } = mac.plans[0]!.plan.steps[0]!;
    expect(text).toContain('it counts:\n- no football\n- the weather for Friday as well');
    // Every step ends with the sentence that the request counts, so the wishes have to be part of it.
    expect(text).toContain('These wishes are the newest part of the request.');
    expect(text).toContain('than the text above or than the request itself');
    expect(wish({ remove: 'no football' })).toEqual(['the weather for Friday as well']);
    // Another device may have taken it back already. Then no other one goes in its place.
    expect(wish({ remove: 'no football' })).toEqual(['the weather for Friday as well']);
    expect(() => wish({ add: 'x'.repeat(201) })).toThrow('This text is too long. 200 characters are possible.');
    for (let i = 0; i < 9; i++) wish({ add: `wish ${i}` });
    expect(() => wish({ add: 'one more' })).toThrow('A task can keep 10 wishes. Take one back first.');
    expect(() => mac.scheduler.wish('not-there', { add: 'x' }, PHONE)).toThrow('This is not in your library any more.');
  });

  it('is told in each step of a workflow, and the end says when there is nothing to report', async () => {
    const mac = new FakeMac();
    const step = (title: string, reads: 'conversation' | number[]) => ({ title, agents: 1, who: 'any' as const, reads, text: `${title}.` });
    const id = mac.add({ tell: 'news', steps: [step('Look', 'conversation'), step('Write', [1])] });
    await mac.runNext(id);
    const [look, write] = mac.plans[0]!.plan.steps;
    expect(look!.text).toMatch(/^Look\.\n\nThis is for Monday/);
    expect(look!.text).not.toContain('NOTHING NEW');
    expect(write!.text).toMatch(/NOTHING NEW\.$/);
  });

  it('names the day in the zone of the task, also on the day after', async () => {
    const mac = new FakeMac('2027-01-04T10:00:00Z');
    const id = mac.add({ ...LESSON, zone: 'America/New_York', rule: { every: 'day', at: '22:00' }, usefulMinutes: 600 });
    await mac.sleepUntil('2027-01-05 02:10', 'America/New_York');
    await mac.pass(5 * MINUTE);
    expect(mac.plans[0]!.plan.steps[0]!.text).toContain('This is for Monday 4 January 2027, 22:00. It is Tuesday 5 January 2027, 2:13 now.');
    expect(new ScheduleStore(mac.db).task(id)!.nextDueAt).toBe(Date.parse('2027-01-06T03:00:00Z'));
  });
});
