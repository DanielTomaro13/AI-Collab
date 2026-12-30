import { describe, expect, it } from 'vitest';
import type { AccessOverview } from '../src/shared/access.js';
import type { LibraryEntry } from '../src/shared/library.js';
import type { LackingConnection, ScheduledRun, ScheduledTask, ScheduleNews, ScheduleView, TimeRule } from '../src/shared/schedules.js';
import type { ProviderHealth } from '../src/shared/types.js';
import { emptyItem } from '../src/web/lib/library.js';
import { canAnyone, ceilingOf, draftProblem, missingNeed, newerWords, newTask, paidAgents } from '../src/web/lib/schedule-draft.js';
import {
  isAlwaysAsleep, joinMissed, sayFirst, sayHeading, sayNews, sayRule, sayRun, sayState, sayWhatWillHappen, sayWhichDay, shortRule,
  showSameTime, usefulChoices, zoneHere,
} from '../src/web/lib/schedule-words.js';

/** The words about scheduled tasks. Times are written as the device writes them, so tests ask for that. */

const ZONE = 'Europe/London';
const SUNDAY = Date.parse('2027-01-03T12:00:00Z');
const at = (wall: string) => Date.parse(`${wall.replace(' ', 'T')}:00Z`);
const clock = (time: string) => new Date(at(`2000-01-01 ${time}`)).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const WORKDAYS: TimeRule = { every: 'week', days: [1, 2, 3, 4, 5], at: '06:50' };

const task: ScheduledTask = {
  title: 'Morning briefing', ask: 'What should it look at?', question: 'The weather in Leeds', text: '', needs: ['web'], rule: WORKDAYS,
  zone: ZONE, usefulMinutes: 300, tell: 'always', remembers: 1, who: [], prefer: [], web: true, projectId: null,
};
const run = (wall: string, more: Partial<ScheduledRun> = {}): ScheduledRun => ({
  dueAt: at(wall), lastDueAt: at(wall), state: 'ready', why: null, times: 1, runId: null, threadId: null, startedAt: at(wall) + 60_000,
  finishedAt: at(wall) + 180_000, seenAt: null, ...more,
});
const view = (more: Partial<ScheduleView> = {}): ScheduleView => ({
  id: 'briefing', task, fromId: 'morning-briefing', state: 'on', why: null, nextDueAt: at('2027-01-04 06:50'), threadId: 't', wishes: [],
  onDevice: 'Phone', updatedAt: 1, history: [], ...more,
});

describe('when a task comes', () => {
  it('is said as people say it', () => {
    const time = clock('06:50');
    expect(sayRule({ every: 'day', at: '06:50' })).toBe(`Every day at ${time}`);
    expect(sayRule(WORKDAYS)).toBe(`Every weekday at ${time}`);
    expect(sayRule({ every: 'week', days: [4, 1], at: '06:50' })).toBe(`Every Monday and Thursday at ${time}`);
    expect(sayRule({ every: 'month', day: 1, at: '06:50' })).toBe(`On the 1st of each month at ${time}`);
    expect(sayRule({ every: 'month', day: 'last', at: '06:50' })).toBe(`On the last day of each month at ${time}`);
    expect([2, 3, 4, 11, 12, 21, 22, 23].map((day) => sayRule({ every: 'month', day, at: '06:50' }).split(' ')[2])).toEqual(
      ['2nd', '3rd', '4th', '11th', '12th', '21st', '22nd', '23rd'],
    );
    expect(sayRule({ every: 'once', date: '2027-01-05', at: '06:50' })).toMatch(/^Once, on Tuesday.*5.*, at /);
    expect(shortRule(WORKDAYS)).toBe(`Weekdays, ${time}`);
    expect(shortRule({ every: 'week', days: [4], at: '06:50' })).toBe(`Thursdays, ${time}`);
    expect(shortRule({ every: 'week', days: [3, 1, 5], at: '06:50' })).toBe(`Mon, Wed and Fri, ${time}`);
    expect(shortRule({ every: 'month', day: 'last', at: '06:50' })).toBe(`Last day of the month, ${time}`);
  });

  it('counts the days in the zone of the task', () => {
    expect(sayWhichDay(at('2027-01-04 06:50'), ZONE, SUNDAY)).toBe('tomorrow');
    expect(sayWhichDay(at('2027-01-07 06:50'), ZONE, SUNDAY)).toBe('on Thursday');
    expect(sayWhichDay(at('2027-02-01 06:50'), ZONE, SUNDAY)).toMatch(/^on Mon.*1/);
    // Half past eight in the evening there is already the next day in London.
    const evening = at('2027-01-05 01:30');
    expect(sayWhichDay(evening, 'America/New_York', at('2027-01-04 15:00'))).toBe('today');
    expect(sayWhichDay(evening, ZONE, at('2027-01-04 15:00'))).toBe('tomorrow');
    expect(sayFirst(view(), at('2027-01-01 12:00'))).toBe(`On. The first one comes on Monday at ${clock('06:50')}.`);
  });

  it('is offered with what happens when the Mac sleeps then', () => {
    const labels = (rule: TimeRule, usefulMinutes: number) => usefulChoices({ rule, usefulMinutes }).map(({ label }) => label);
    expect(labels(WORKDAYS, 300)).toContain(`Do it when it wakes, until ${clock('11:50')}`);
    expect(labels(WORKDAYS, 300)[0]).toBe('Leave it out');
    expect(labels(WORKDAYS, 300).at(-1)).toBe('Do it when it wakes, within a day');
    expect(labels({ every: 'day', at: '18:30' }, 600)).toContain(`Do it when it wakes, until ${clock('04:30')} the next day`);
    expect(labels({ every: 'month', day: 1, at: '09:00' }, 14 * 24 * 60).at(-1)).toBe('Do it when it wakes, within 14 days');
  });
});

const access: AccessOverview = {
  agents: [
    { provider: 'claude', limit: { web: true, files: true, changes: true }, supported: { web: true, files: true, changes: true } },
    { provider: 'grok', limit: { web: false, files: true, changes: false }, supported: { web: true, files: true, changes: false } },
    { provider: 'codex', limit: { web: true, files: true, changes: false }, supported: { web: true, files: false, changes: false } },
  ],
  projects: [{ id: 'shop', name: 'Recipe box', available: true, changes: false }],
} as AccessOverview;

describe('what will happen', () => {
  it('is said before anything is switched on', () => {
    const [when, next, may, mac, fresh] = sayWhatWillHappen(task, access, SUNDAY);
    expect(when).toBe(`Every weekday at ${clock('06:50')}, time in London. Like 22 questions a month from your plans.`);
    expect(next).toMatch(/^Next: Mon.*4.* · Tue.*5.* · Wed.*6.*\.$/);
    expect(may).toBe('It may search the web. It cannot change files, send anything or use a paid API.');
    expect(mac).toBe('Your Mac has to be on and signed in. A MacBook sleeps when its lid is closed or when it runs on battery.');
    expect(fresh).toBe('Each time starts fresh. It knows your question, your wishes, its last results and what you wrote below the last one.');
  });

  it('names what it may use, and counts every question', () => {
    const says = (more: Partial<ScheduledTask>) => sayWhatWillHappen({ ...task, ...more }, access, SUNDAY);
    expect(says({ web: true, projectId: 'shop' })[2]).toBe(
      'It may search the web and read the files in Recipe box. It cannot change files, send anything or use a paid API. ' +
        'With web search and files both on, text from files could end up in searches.',
    );
    expect(says({ web: false, projectId: 'shop' })[2]).toBe('It may read the files in Recipe box. It cannot change files, send anything or use a paid API.');
    expect(says({ web: false })[2]).toBe('It cannot search the web, change files, send anything or use a paid API.');
    expect(says({ web: true, connections: ['notes'] })[2]).toBe(
      'It may search the web and use what you have connected. It cannot change files or use a paid API.',
    );
    expect(says({ remembers: 0 })[4]).toBe('Each time starts fresh. It knows your question, your wishes and what you wrote below the last result.');
    const step = { title: 'Look', agents: 2, who: 'any' as const, reads: 'conversation' as const, text: 'Look.' };
    expect(says({ steps: [step, { ...step, agents: 1 }] })[0]).toMatch(/Like 66 questions a month from your plans\.$/);
    const once = says({ rule: { every: 'once', date: '2027-01-05', at: '08:00' } });
    expect(once[0]).toMatch(/Like 1 question from your plans\.$/);
    expect(says({ rule: { every: 'once', date: '2027-01-01', at: '08:00' } })[1]).toBe('This time is over. Choose another one.');
  });
});

describe('how a task goes', () => {
  const says = (more: Partial<ScheduleView>, now = SUNDAY) => sayState(view(more), now);

  it('is one line, with what helps', () => {
    const rule = `Weekdays, ${clock('06:50')}`;
    expect(says({})).toEqual({ words: `${rule} · next tomorrow`, isProblem: false });
    expect(says({ history: [run('2027-01-01 06:50', { state: 'running' })] }).words).toBe(`${rule} · at work now`);
    expect(says({ state: 'off', nextDueAt: null }).words).toBe(`${rule} · not switched on yet`);
    expect(says({ state: 'off', nextDueAt: null, history: [run('2027-01-03 11:00')] }).words).toBe('This was a try. It is not switched on yet.');
    expect(says({ state: 'paused', why: 'paused_by_you' })).toEqual({ words: 'You paused it.', isProblem: false });
    expect(says({ state: 'paused', why: 'not_allowed', about: { need: 'folder' } }).words).toBe(
      'This task needs its project folder, and it is switched off now.',
    );
    expect(says({ state: 'paused', why: 'failed_3', about: { agent: 'grok', last: 'agent_failed' } }).words).toBe(
      'Paused, because it did not work three times in a row: Grok did not answer, and no other agent could step in.',
    );
    const missed = run('2027-01-01 06:50', { state: 'missed', why: 'asleep', startedAt: null });
    expect(says({ history: [missed] })).toEqual({
      words: `Fri ${clock('06:50')} missed, Mac asleep · next tomorrow`,
      isProblem: true,
      act: { label: 'Do it now', how: { dueAt: missed.dueAt } },
    });
    const once: ScheduledTask = { ...task, rule: { every: 'once', date: '2027-01-02', at: '06:50' } };
    expect(says({ task: once, state: 'off', nextDueAt: null, history: [run('2027-01-02 06:50')] }).words).toMatch(/ · this time is over$/);
  });

  it('says that it cannot run instead of when it comes next, and why', () => {
    const rule = `Weekdays, ${clock('06:50')}`;
    const lacks = [{ name: 'Notes', why: 'off' as const }];
    expect(says({ lacks })).toEqual({ words: `${rule} · cannot run: Notes is switched off now`, isProblem: true });
    const missed = run('2027-01-01 06:50', { state: 'missed', why: 'asleep', startedAt: null });
    expect(says({ lacks, history: [missed] })).toEqual({ words: `${rule} · cannot run: Notes is switched off now`, isProblem: true });
    expect(says({ lacks: [{ name: 'Notes', why: 'off_here' }, { name: 'Mail', why: 'off_here' }] }).words).toMatch(
      / · cannot run: Notes and Mail are switched off in its conversation$/,
    );
    expect(says({ lacks: [{ name: null, why: 'gone' }, { name: 'Notes', why: 'sign_in' }] }).words).toMatch(
      / · cannot run: Notes needs your sign-in on the Mac, and a connection is not there any more$/,
    );
    expect(says({ lacks: [{ name: 'Notes', why: 'no_agent' }] }).words).toMatch(/ · cannot run: none of its agents can use Notes$/);
    expect(says({ lacks, history: [run('2027-01-03 06:50', { state: 'running' })] }).words).toBe(`${rule} · at work now`);
  });

  it('names the connections for which it is paused', () => {
    const paused = (...lacks: LackingConnection[]) =>
      says({ state: 'paused', why: 'not_allowed', about: { need: 'connection', ...(lacks.length > 0 ? { lacks } : {}) } }).words;
    const [notes, mail] = [(why: LackingConnection['why']) => ({ name: 'Notes', why }), (why: LackingConnection['why']) => ({ name: 'Mail', why })];
    const gone: LackingConnection = { name: null, why: 'gone' };
    expect(paused(notes('off'))).toBe('This task needs Notes, and it is switched off now.');
    expect(paused(notes('off'), mail('off'))).toBe('This task needs Notes and Mail, and they are switched off now.');
    expect(paused(notes('off_here'))).toBe('This task needs Notes, and it is switched off in its conversation.');
    expect(paused(notes('sign_in'))).toBe('This task needs Notes, and it needs your sign-in on the Mac.');
    expect(paused(notes('asks'))).toBe('This task needs Notes, and it has nothing that runs without asking.');
    expect(paused(notes('no_agent'))).toBe('This task needs Notes, and none of its agents can use it.');
    expect(paused(notes('no_agent'), mail('no_agent'))).toBe('This task needs Notes and Mail, and none of its agents can use them together.');
    expect(paused(gone)).toBe('This task needs a connection, and it is not there any more.');
    expect(paused(gone, gone)).toBe('This task needs 2 connections, and they are not there any more.');
    expect(paused(notes('off'), mail('sign_in'))).toBe('This task cannot run: Notes is switched off now, and Mail needs your sign-in on the Mac.');
    // Written down before they were named.
    expect(paused()).toBe('This task needs a connection, and it is switched off now.');
  });

  it('says as well what became of a try, and of a time that was meant for once', () => {
    const failed = run('2027-01-03 11:00', { state: 'failed', why: 'agent_failed' });
    const act = { label: 'Do it now', how: { dueAt: failed.dueAt } };
    expect(says({ state: 'off', nextDueAt: null, history: [failed] })).toEqual({
      words: `Sun ${clock('11:00')} did not work, no answer · not switched on yet`, isProblem: true, act,
    });
    const once: ScheduledTask = { ...task, rule: { every: 'once', date: '2027-01-02', at: '06:50' } };
    const missed = run('2027-01-02 06:50', { state: 'missed', why: 'off', startedAt: null });
    expect(says({ task: once, state: 'off', nextDueAt: null, history: [missed] })).toEqual({
      words: `Sat ${clock('06:50')} missed, Mac off · this time is over`, isProblem: true, act: { ...act, how: { dueAt: missed.dueAt } },
    });
  });

  it('says what it waits for, by name and with the time', () => {
    const until = SUNDAY + 3 * 3_600_000;
    const waits = (why: string | null, about?: ScheduledRun['about']) =>
      says({ history: [run('2027-01-03 06:50', { state: 'waiting', why, about })] });
    const time = new Date(until).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    expect(waits('limit', { agent: 'claude', until }).words).toBe(`Sun ${clock('06:50')} waits. Claude is at its limit until ${time}. It runs then.`);
    expect(waits('left_for_you')).toMatchObject({ isProblem: true, act: { label: 'Do it anyway', how: { anyway: true } } });
    expect(waits(null)).toMatchObject({ isProblem: false, words: expect.stringContaining('begins in a moment') });
  });

  it('notices a time at which the Mac always sleeps', () => {
    const asleep = (wall: string, more = {}) => run(wall, { state: 'missed', why: 'asleep', startedAt: null, ...more });
    const three = [asleep('2027-01-01 06:50'), asleep('2026-12-31 06:50'), asleep('2026-12-30 06:50')];
    expect(isAlwaysAsleep(view({ history: three }))).toBe(true);
    expect(says({ history: three })).toEqual({
      words: `Your Mac is always asleep at ${clock('06:50')}.`, isProblem: true, change: 'Choose another time',
    });
    expect(isAlwaysAsleep(view({ history: [asleep('2026-12-30 06:50', { times: 3 })] }))).toBe(true);
    expect(isAlwaysAsleep(view({ history: three.slice(1) }))).toBe(false);
    expect(isAlwaysAsleep(view({ history: three.map((one, i) => (i === 1 ? { ...one, why: 'off' } : one)) }))).toBe(false);
  });

  it('is written down in one short line for each time', () => {
    const line = (more: Partial<ScheduledRun>, wall = '2027-01-01 06:50') => sayRun(run(wall, more), ZONE, SUNDAY);
    const time = clock('06:50');
    expect(line({})).toBe(`Fri ${time} ready`);
    expect(line({ state: 'nothing_new' })).toBe(`Fri ${time} nothing new`);
    expect(line({ state: 'missed', why: 'asleep' })).toBe(`Fri ${time} missed, Mac asleep`);
    expect(line({ state: 'failed', why: 'agent_failed' })).toBe(`Fri ${time} did not work, no answer`);
    expect(line({ state: 'failed', why: 'stopped' })).toBe(`Fri ${time} stopped by you`);
    expect(line({ why: 'asleep', startedAt: at('2027-01-01 09:12') })).toBe(`Fri ${time} ready, ran at ${clock('09:12')}`);
    expect(line({}, '2026-12-01 06:50')).toMatch(/^(1 Dec|Dec 1) /);
    const many = line({ state: 'missed', why: 'off', times: 4, lastDueAt: at('2027-01-10 06:50') }, '2027-01-07 06:50');
    expect(many).toMatch(/^Missed 4 times, .*7.* to .*10.*: your Mac was off$/);
  });

  it('stands in one line for all that were missed in a row for one reason', () => {
    const missed = (wall: string, why = 'asleep', more: Partial<ScheduledRun> = {}) => run(wall, { state: 'missed', why, startedAt: null, ...more });
    const joined = joinMissed([
      missed('2027-01-09 06:50'), missed('2027-01-08 06:50'), missed('2027-01-06 06:50', 'asleep', { times: 2, lastDueAt: at('2027-01-07 06:50') }),
      missed('2027-01-05 06:50', 'offline'), run('2027-01-04 06:50'), missed('2027-01-03 06:50', 'offline'),
    ]);
    expect(joined.map(({ dueAt, lastDueAt, times, why }) => [new Date(dueAt).getUTCDate(), new Date(lastDueAt).getUTCDate(), times, why])).toEqual([
      [6, 9, 4, 'asleep'], [5, 5, 1, 'offline'], [4, 4, 1, null], [3, 3, 1, 'offline'],
    ]);
  });

  it('heads its result with the day, and says why it came later', () => {
    const due = at('2027-01-05 06:50');
    expect(sayHeading(due, ZONE, run('2027-01-05 06:50')).when).toMatch(/^Tuesday.*5.*, /);
    expect(sayHeading(due, ZONE, run('2027-01-05 06:50')).more).toBe('');
    expect(sayHeading(due, ZONE, undefined).more).toBe('');
    const late = run('2027-01-05 06:50', { startedAt: at('2027-01-05 09:12'), why: 'asleep' });
    expect(sayHeading(due, ZONE, late).more).toBe(`ran at ${clock('09:12')}, your Mac was asleep`);
    expect(sayHeading(due, ZONE, run('2027-01-05 06:50', { state: 'nothing_new' })).more).toBe('nothing new');
    const leftOut = (steps: number) => sayHeading(due, ZONE, run('2027-01-05 06:50', { leftOut: steps })).more;
    expect([1, 2].map(leftOut)).toEqual(['1 step needed your yes and was left out', '2 steps needed your yes and were left out']);
  });

  it('is news in one row', () => {
    const news: ScheduleNews = {
      taskId: 'b', title: 'Morning briefing', threadId: 't', dueAt: SUNDAY, state: 'ready', why: null, times: 1, finishedAt: SUNDAY, at: '06:50', zone: ZONE,
    };
    const time = new Date(SUNDAY).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    expect(sayNews(news, SUNDAY)).toBe(`Morning briefing · ready since ${time}`);
    expect(sayNews(news, SUNDAY + 2 * 86_400_000)).toBe(`Morning briefing · ready since Sunday, ${time}`);
    expect(sayNews({ ...news, state: 'missed', why: 'asleep' }, SUNDAY)).toBe('Morning briefing did not run: Mac asleep');
    expect(sayNews({ ...news, state: 'missed', why: 'off', times: 4 }, SUNDAY)).toBe('Morning briefing did not run 4 times: Mac off');
    expect(sayNews({ ...news, state: 'paused', why: 'device_signed_out' }, SUNDAY)).toBe('Morning briefing is paused');
    expect(sayNews({ ...news, state: 'failed', why: 'agent_failed' }, SUNDAY)).toBe('Morning briefing did not work: no answer');
  });

  it('only asks about the zone when the clocks differ', () => {
    expect(showSameTime('Europe/Berlin', 'Europe/Vienna', SUNDAY)).toBe(true);
    expect(showSameTime('Europe/London', 'America/New_York', SUNDAY)).toBe(false);
    expect(showSameTime('Moon/Crater', zoneHere(), SUNDAY)).toBe(true);
  });
});

describe('setting a task up', () => {
  const entry: LibraryEntry = {
    item: {
      ...emptyItem('schedule', 'morning-briefing'), title: 'Morning briefing', ask: 'What should it look at?', text: 'Write it.', needs: ['web'],
      schedule: { rule: WORKDAYS, usefulMinutes: 300, tell: 'always', remembers: 1 },
    },
    from: 'app', changed: false, newerOriginal: false, note: 'Weather first.', lastUsedAt: null, updatedAt: null,
  };

  it('begins with what the ready-made one says, and nothing is allowed yet', () => {
    const draft = newTask({ entry }, ZONE);
    expect(draft).toMatchObject({ title: 'Morning briefing', question: '', rule: WORKDAYS, zone: ZONE, web: false, projectId: null, who: [] });
    expect(draft.text).toMatch(/^Write it\.\n\n[^]*Weather first\.$/);
    expect(missingNeed(draft)).toBe('It needs web search.');
    expect(missingNeed({ ...draft, web: true })).toBeNull();
    expect(missingNeed({ ...draft, needs: ['folder'] })).toBe('It needs a project folder.');
    const short = { ...entry, item: { ...entry.item, schedule: { ...entry.item.schedule!, usefulMinutes: 5 } } };
    expect(newTask({ entry: short }, ZONE).usefulMinutes).toBe(30);
  });

  it('knows when the ready-made one has other words by now', () => {
    const made = newTask({ entry }, ZONE);
    expect(newerWords(made, entry)).toBeNull();
    expect(newerWords(made, undefined)).toBeNull();
    // What the owner has typed and chosen is no other version.
    expect(newerWords({ ...made, question: 'Leeds', title: 'News', web: true }, entry)).toBeNull();
    const changed = { ...entry, item: { ...entry.item, text: 'Write it in five lines.' } };
    expect(newerWords(made, changed)?.text).toMatch(/^Write it in five lines\./);
    const step = { title: 'Look', agents: 1, who: 'any' as const, reads: 'conversation' as const, text: 'Look.' };
    expect(newerWords(made, { ...entry, item: { ...entry.item, steps: [step] } })?.steps).toHaveLength(1);
  });

  it('takes a question of the owner as it is', () => {
    const question = 'Which of my plants need water today, and which ones can wait until the weekend?';
    expect(newTask({ question }, ZONE)).toMatchObject({ question, title: 'Which of my plants need water today…', text: '', needs: [] });
  });

  it('takes whom a question begins with as whoever does the task', () => {
    const made = (question: string) => {
      const { title, question: words, who } = newTask({ question }, ZONE);
      return { title, words, who };
    };
    expect(made('@claude water the plants?')).toEqual({ title: 'water the plants?', words: 'water the plants?', who: ['claude'] });
    expect(made('@ChatGPT, @grok: water them?')).toMatchObject({ words: 'water them?', who: ['codex', 'grok'] });
    expect(made('@claude and @grok water them?')).toMatchObject({ words: 'water them?', who: ['claude', 'grok'] });
    expect(made('@claude, @grok & @chatgpt: water them?')).toMatchObject({ words: 'water them?', who: ['claude', 'grok', 'codex'] });
    expect(made('@claude and the cat')).toMatchObject({ words: 'and the cat', who: ['claude'] });
    expect(made('@claude’s list, but shorter')).toMatchObject({ words: '@claude’s list, but shorter', who: [] });
    expect(made('@all water them?')).toMatchObject({ words: 'water them?', who: [] });
    expect(made('What does @claude say?')).toMatchObject({ words: 'What does @claude say?', who: [] });
  });

  it('says what is still missing, and where', () => {
    const wrong = (more: Partial<ScheduledTask>) => draftProblem({ ...task, ...more }, SUNDAY);
    expect(wrong({})).toBeNull();
    expect(wrong({ title: ' ' })).toEqual({ field: 'title', words: 'Give it a name.' });
    expect(wrong({ question: '' })).toEqual({ field: 'question', words: 'Answer this first: What should it look at?' });
    expect(wrong({ rule: { every: 'week', days: [], at: '08:00' } })?.words).toBe('Choose at least one day.');
    expect(wrong({ rule: { every: 'once', date: '2027-01-02', at: '08:00' } })?.words).toBe('This time is over. Choose another one.');
  });

  it('allows what stands on the screen, never more, and never changes to files', () => {
    const nothing = { web: false, files: false, changes: false };
    expect(ceilingOf(task, access)).toEqual({ claude: { ...nothing, web: true }, grok: nothing, codex: { ...nothing, web: true } });
    expect(ceilingOf({ ...task, web: false, projectId: 'shop' }, access)).toEqual({
      claude: { ...nothing, files: true }, grok: { ...nothing, files: true }, codex: nothing,
    });
    expect(ceilingOf({ ...task, connections: ['notes'] }, access).grok).toEqual({ ...nothing, connections: ['notes'] });
  });

  it('knows who would cost money, and whether anybody may search', () => {
    const providers = [{ provider: 'claude', transport: 'api' }, { provider: 'grok', transport: 'mock' }] as unknown as ProviderHealth[];
    expect(paidAgents(providers)).toEqual(['claude']);
    expect(canAnyone('web', task, access, [])).toBe(true);
    expect(canAnyone('web', task, access, ['claude', 'codex'])).toBe(false);
    expect(canAnyone('web', { ...task, who: ['grok'] }, access, [])).toBe(false);
  });
});
