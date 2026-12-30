import { describe, expect, it, vi } from 'vitest';
import { ScheduleStore } from '../src/server/schedules/store.js';
import { DAY, FakeMac, HOUR, LESSON, MINUTE } from './schedule-harness.js';

/** When a task runs, and what happens to the times at which the Mac was not there. */

describe('a task that is on', () => {
  it('runs at its time, once, and says so', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    expect(mac.wall(mac.view(id).nextDueAt!)).toBe('2027-01-04 06:50');
    await mac.until('2027-01-04 06:50');
    expect(mac.view(id).history).toMatchObject([{ state: 'running' }]);
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    expect(mac.told).toEqual(['Your 6:50 task is ready.']);
    expect(mac.pushes[0]!.threadId).toBe(mac.view(id).threadId);
    await mac.until('2027-01-06 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready', '2027-01-05 06:50 ready', '2027-01-06 06:50 ready']);
    expect(mac.plans).toHaveLength(3);
    expect(mac.warnings).toEqual([]);
  });

  it('has the only timer, which ends with the last thing to wait for', async () => {
    const mac = new FakeMac();
    expect(mac.timers).toBe(0);
    const id = mac.add();
    expect(mac.timers).toBe(1);
    mac.scheduler.pauseAll();
    expect(mac.timers).toBe(0);
    mac.scheduler.goOnWithAll();
    expect(mac.timers).toBe(1);
    mac.scheduler.remove(id);
    expect(mac.timers).toBe(0);
  });

  it('that is meant for once is off after that', async () => {
    const mac = new FakeMac();
    const id = mac.add({ rule: { every: 'once', date: '2027-01-04', at: '08:00' } });
    await mac.until('2027-01-04 08:30');
    expect(mac.view(id)).toMatchObject({ state: 'off', nextDueAt: null });
    expect(mac.history(id)).toEqual(['2027-01-04 08:00 ready']);
    expect(mac.timers).toBe(0);
  });

  it('keeps to its own zone, also when the clocks change', async () => {
    const mac = new FakeMac('2027-03-12T12:00:00Z');
    const id = mac.add({ zone: 'America/New_York', rule: { every: 'day', at: '02:30' }, usefulMinutes: 60 });
    await mac.pass(3 * DAY);
    const at = mac.view(id).history.toReversed().map(({ dueAt }) => new Date(dueAt).toISOString().slice(0, 16));
    // On 14 March 2:30 does not exist there, so it comes at 3:00.
    expect(at).toEqual(['2027-03-13T07:30', '2027-03-14T07:00', '2027-03-15T06:30']);
  });
});

describe('an end that cannot be written down', () => {
  it('is tried again with the next look, and the app goes on meanwhile', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    // Of a look that never comes to its end nobody would hear, so this one gives up after many.
    const latest = mac.repo.getLatestSeq.bind(mac.repo);
    const broken = vi.spyOn(mac.repo, 'getLatestSeq').mockImplementation((thread) => {
      if (broken.mock.calls.length > 50) return latest(thread);
      throw new Error('The disk is full');
    });
    await mac.pass(2 * MINUTE);
    expect(broken.mock.calls.length).toBeGreaterThan(1);
    expect(broken.mock.calls.length).toBeLessThan(10);
    const store = vi.spyOn(ScheduleStore.prototype, 'putLine').mockImplementation(() => {
      throw new Error('The disk is full');
    });
    await mac.pass(MINUTE);
    expect(mac.view(id).history).toMatchObject([{ state: 'running' }]);
    store.mockRestore();
    broken.mockRestore();
    await mac.pass(MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    expect(mac.warnings.length).toBeGreaterThan(1);
  });
});

describe('a Mac that was asleep', () => {
  it('makes up for a time that is still of use, when it is awake to stay', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.sleepUntil('2027-01-04 08:30');
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'asleep' }]);
    await mac.pass(2 * MINUTE);
    expect(mac.plans).toHaveLength(0);
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready asleep']);
    expect(mac.told).toEqual(['Your Mac is awake again. A task is ready.']);
  });

  it('begins at once when a device of the owner has just asked for something', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.sleepUntil('2027-01-04 08:30');
    mac.scheduler.ofThread(mac.repo.listThreads()[0]!.id);
    await mac.pass(MINUTE / 3);
    expect(mac.view(id).history[0]!.state).toBe('running');
  });

  it('leaves out what is too late, in one line and one sentence for many', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    const other = mac.add({ ...LESSON, rule: { every: 'day', at: '07:10' } });
    const third = mac.add({ ...LESSON, title: 'Dinner plan for the week', rule: { every: 'week', days: [2], at: '17:00' } });
    await mac.sleepUntil('2027-01-07 15:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 to 2027-01-07 06:50 (4) missed asleep']);
    expect(mac.history(other)).toEqual(['2027-01-04 07:10 to 2027-01-07 07:10 (4) missed asleep']);
    expect(mac.history(third)).toEqual(['2027-01-05 17:00 missed asleep']);
    await mac.pass(HOUR);
    expect(mac.told).toEqual(['3 of your tasks did not run, because your Mac was asleep.']);
    expect(mac.plans).toEqual([]);
  });

  it('does what is most urgent first, one after the other, and tells it once', async () => {
    const mac = new FakeMac('2027-01-04T04:00:00Z');
    const urgent = mac.add({ usefulMinutes: 180 });
    const useful = { ...LESSON, usefulMinutes: 4 * 24 * 60 };
    const others = [1, 2, 3, 4].map((n) =>
      mac.add({ ...useful, title: `Lesson ${n}`, rule: { every: 'week', days: [1 + n], at: '05:00' } }),
    );
    mac.reply = () => ({ text: 'Done.', takes: 2.5 * MINUTE });
    await mac.sleepUntil('2027-01-08 07:00');
    await mac.pass(HOUR);
    expect(mac.plans.map(({ plan }) => plan.title)).toEqual(['Morning briefing', 'Lesson 1', 'Lesson 2', 'Lesson 3', 'Lesson 4']);
    expect(mac.history(urgent)).toEqual(['2027-01-04 06:50 to 2027-01-07 06:50 (4) missed asleep', '2027-01-08 06:50 ready asleep']);
    for (const id of others) expect(mac.history(id)).toHaveLength(1);
    for (const [i, { at }] of mac.plans.entries()) if (i > 0) expect(at - mac.plans[i - 1]!.at).toBeGreaterThanOrEqual(2.5 * MINUTE);
    expect(mac.told).toEqual(['Your Mac is awake again. 5 tasks are ready.']);
  });

  it('never comes closer than half an hour to the next time', async () => {
    const mac = new FakeMac();
    const id = mac.add({ usefulMinutes: 24 * 60 });
    await mac.sleepUntil('2027-01-05 06:21');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 missed asleep']);
    await mac.until('2027-01-05 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 missed asleep', '2027-01-05 06:50 ready']);
  });

  it('starts again what fell asleep in the middle, which is no failure, and not more than three times', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    await mac.sleep(20 * MINUTE);
    expect(mac.view(id).history).toMatchObject([{ state: 'waiting', why: 'asleep' }]);
    await mac.pass(3.4 * MINUTE);
    expect(mac.plans).toHaveLength(2);
    await mac.sleep(20 * MINUTE);
    await mac.pass(10 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready asleep']);

    await mac.until('2027-01-05 06:50');
    for (let i = 0; i < 3; i++) {
      await mac.sleep(20 * MINUTE);
      await mac.pass(3.4 * MINUTE);
    }
    expect(mac.plans).toHaveLength(6);
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 missed asleep');
    expect(mac.view(id).state).toBe('on');
  });

  it('keeps an answer that came through all the same', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    mac.setClock('2027-01-04T07:30:00Z');
    await mac.look();
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
  });

  it('stops telling the same thing each morning', async () => {
    const mac = new FakeMac('2027-01-04T18:00:00Z');
    const id = mac.add({ usefulMinutes: 60 });
    for (let day = 5; day <= 9; day++) {
      await mac.sleepUntil(`2027-01-0${day} 18:00`);
      await mac.pass(HOUR);
    }
    expect(mac.told).toEqual([
      'Your 6:50 task did not run, because your Mac was asleep.',
      'Your 6:50 task did not run, because your Mac was asleep.',
      'Your Mac is always asleep at 6:50. Tap to choose another time.',
    ]);
    expect(mac.history(id)).toHaveLength(5);
    mac.isOffline = true;
    await mac.until('2027-01-10 12:00');
    expect(mac.told.at(-1)).toBe('Your 6:50 task did not run, because your Mac had no internet connection.');
    expect(mac.told).toHaveLength(4);
  });
});

describe('an app that was not running', () => {
  it('says whether the Mac was off, was updated, or only the app was gone', async () => {
    const mac = new FakeMac();
    const id = mac.add({ usefulMinutes: 30 });
    await mac.until('2027-01-04 06:45');
    await mac.restart(DAY / 24);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 missed not_running']);
    await mac.until('2027-01-05 06:45');
    await mac.restart(DAY / 24, { isOff: true });
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 missed off');
    await mac.until('2027-01-06 06:45');
    await mac.restart(10 * MINUTE, { build: 'two' });
    expect(mac.view(id).history[0]).toMatchObject({ state: 'waiting', why: 'updating' });
    await mac.pass(10 * MINUTE);
    expect(mac.history(id).at(-1)).toBe('2027-01-06 06:50 ready updating');
    await mac.until('2027-01-07 06:45');
    // Longer than an update takes, so the update is not the reason.
    await mac.restart(2 * HOUR, { build: 'three' });
    expect(mac.history(id).at(-1)).toBe('2027-01-07 06:50 missed not_running');
  });

  it('puts a week into one line', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.restart(7 * DAY + 10 * HOUR, { isOff: true });
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 to 2027-01-11 06:50 (8) missed off']);
    expect(mac.told).toEqual(['Your 6:50 task did not run, because your Mac was off.']);
  });

  it('goes on with what it was doing', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    await mac.restart(MINUTE);
    expect(mac.view(id).history[0]!.state).toBe('running');
    await mac.pass(3 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    expect(mac.plans).toHaveLength(1);
  });

  it('takes it for a failure when it was cut off twice, except after an update', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    await mac.restart(MINUTE, { cutOff: { state: 'gaps', why: 'cut_off' } });
    await mac.pass(3 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 failed cut_off']);
    expect(mac.told).toEqual(['Your 6:50 task did not run, because AI-Collab was stopped in the middle of it.']);
    await mac.until('2027-01-05 06:50');
    await mac.restart(MINUTE, { build: 'two', cutOff: { state: 'gaps', why: 'cut_off' } });
    await mac.pass(5 * MINUTE);
    expect(mac.history(id).at(-1)).toBe('2027-01-05 06:50 ready updating');
  });

  it('starts anew what had not really begun', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    const [lost] = mac.workflows.splice(0);
    mac.repo.updateRunStatus(lost!.runId, 'interrupted');
    await mac.restart(MINUTE);
    await mac.pass(5 * MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready cut_off']);
  });

  it('hears of a result that came while it was starting', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 06:50');
    mac.scheduler.stop();
    // The runner has stored the end, but nobody listened.
    Object.assign(mac, { listener: () => {} });
    await mac.pass(2 * MINUTE);
    mac.launch();
    await mac.pass(MINUTE);
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    expect(mac.scheduler.overview().usedToday).toBe(1);
  });
});

describe('a clock that somebody sets', () => {
  it('back: what was only missed is still to come, and what ran does not run again', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    await mac.until('2027-01-04 07:00');
    mac.setClock('2027-01-04T06:00:00Z');
    await mac.look();
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    await mac.until('2027-01-04 08:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready']);
    expect(mac.plans).toHaveLength(1);
  });

  it('a year ahead and back again', async () => {
    const mac = new FakeMac();
    const id = mac.add();
    mac.setClock('2028-01-04T06:00:00Z');
    await mac.look();
    expect(mac.view(id).history).toMatchObject([{ state: 'missed', times: 365 }]);
    await mac.until('2028-01-04 07:00');
    expect(mac.plans).toHaveLength(1);
    mac.setClock('2027-01-04T06:05:00Z');
    await mac.look();
    expect(mac.history(id)).toEqual([]);
    expect(mac.wall(mac.view(id).nextDueAt!)).toBe('2027-01-04 06:50');
    await mac.until('2027-01-05 07:00');
    expect(mac.history(id)).toEqual(['2027-01-04 06:50 ready', '2027-01-05 06:50 ready']);
  });
});
