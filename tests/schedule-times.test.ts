import { describe, expect, it } from 'vitest';
import {
  isNothingNew,
  isZone,
  missedInARow,
  nextTimes,
  questionsEachTime,
  questionsPerMonth,
  wallClock,
  type TimeRule,
} from '../src/shared/schedules.js';
import type { WorkflowStep } from '../src/shared/workflows.js';

const HOUR = 3_600_000;

/** What the clocks there show at the next times. */
const times = (rule: TimeRule, zone: string, after: string, n: number): string[] =>
  nextTimes(rule, zone, Date.parse(after), n).map((at) => new Date(wallClock(at, zone)).toISOString().slice(0, 16).replace('T', ' '));

describe('the times of a task', () => {
  it('are on the days that were chosen, after now', () => {
    const after = '2027-01-01T12:00Z';
    expect(times({ every: 'day', at: '06:50' }, 'Europe/London', after, 2)).toEqual(['2027-01-02 06:50', '2027-01-03 06:50']);
    expect(times({ every: 'day', at: '18:30' }, 'Europe/London', after, 1)).toEqual(['2027-01-01 18:30']);
    expect(times({ every: 'day', at: '12:00' }, 'Europe/London', after, 1)).toEqual(['2027-01-02 12:00']);
    expect(times({ every: 'week', days: [1, 2, 3, 4, 5], at: '06:50' }, 'Europe/London', after, 3)).toEqual([
      '2027-01-04 06:50',
      '2027-01-05 06:50',
      '2027-01-06 06:50',
    ]);
    expect(times({ every: 'week', days: [7], at: '17:20' }, 'Europe/London', after, 2)).toEqual(['2027-01-03 17:20', '2027-01-10 17:20']);
    expect(times({ every: 'month', day: 28, at: '09:00' }, 'Europe/London', after, 3)).toEqual([
      '2027-01-28 09:00',
      '2027-02-28 09:00',
      '2027-03-28 09:00',
    ]);
    expect(times({ every: 'month', day: 'last', at: '09:00' }, 'Europe/London', '2028-01-31T10:00Z', 3)).toEqual([
      '2028-02-29 09:00',
      '2028-03-31 09:00',
      '2028-04-30 09:00',
    ]);
  });

  it('come once when they are meant once, and not when that is over', () => {
    const rule: TimeRule = { every: 'once', date: '2027-02-14', at: '08:00' };
    expect(times(rule, 'Europe/London', '2027-01-01T12:00Z', 3)).toEqual(['2027-02-14 08:00']);
    expect(times(rule, 'Europe/London', '2027-02-14T08:00Z', 3)).toEqual([]);
  });

  it('are those of the zone the task is for, whatever day it is elsewhere', () => {
    const rule: TimeRule = { every: 'day', at: '06:50' };
    const [there] = nextTimes(rule, 'Pacific/Auckland', Date.parse('2027-01-01T12:00Z'), 1);
    expect(new Date(there!).toISOString()).toBe('2027-01-01T17:50:00.000Z');
    const [half] = nextTimes(rule, 'Asia/Kolkata', Date.parse('2027-01-01T12:00Z'), 1);
    expect(new Date(half!).toISOString()).toBe('2027-01-02T01:20:00.000Z');
  });

  it('stay on their day when the clocks change', () => {
    const rule: TimeRule = { every: 'day', at: '02:30' };
    expect(times(rule, 'Europe/Berlin', '2027-03-26T12:00Z', 3)).toEqual(['2027-03-27 02:30', '2027-03-28 03:00', '2027-03-29 02:30']);
    const [before, twice, after] = nextTimes(rule, 'Europe/Berlin', Date.parse('2027-10-29T12:00Z'), 3) as [number, number, number];
    expect([twice - before, after - twice]).toEqual([24 * HOUR, 25 * HOUR]);
    // In Beirut the clocks change at midnight, in Lord Howe by half an hour.
    expect(times({ every: 'day', at: '00:00' }, 'Asia/Beirut', '2027-03-26T12:00Z', 3)).toEqual([
      '2027-03-27 00:00',
      '2027-03-28 01:00',
      '2027-03-29 00:00',
    ]);
    expect(times({ every: 'day', at: '02:10' }, 'Australia/Lord_Howe', '2027-10-01T12:00Z', 2)).toEqual([
      '2027-10-02 02:10',
      '2027-10-03 02:30',
    ]);
  });

  it('come once a day in every zone, all year round', () => {
    for (const zone of Intl.supportedValuesOf('timeZone')) {
      for (const [at, first] of [
        ['02:30', '2027-03-01T12:00Z'],
        ['00:00', '2027-10-01T12:00Z'],
      ] as const) {
        const found = nextTimes({ every: 'day', at }, zone, Date.parse(first), 45);
        expect(found).toHaveLength(45);
        const days = found.map((time) => new Date(wallClock(time, zone)).toISOString().slice(0, 10));
        expect(new Set(days).size, `${zone} ${at}`).toBe(45);
        for (const [i, time] of found.slice(1).entries()) {
          const apart = (time - found[i]!) / HOUR;
          expect(apart >= 22 && apart <= 26, `${zone} ${at} ${apart}`).toBe(true);
        }
      }
    }
  });

  it('need a zone that exists', () => {
    expect(isZone('Europe/London')).toBe(true);
    expect(isZone('Europe/Atlantis')).toBe(false);
  });
});

describe('what a task costs', () => {
  it('is counted as a user would count it', () => {
    const month = (rule: TimeRule) => questionsPerMonth(rule, 1);
    expect(month({ every: 'day', at: '06:50' })).toBe(30);
    expect(month({ every: 'week', days: [5, 1, 2, 3, 4], at: '06:50' })).toBe(22);
    expect(month({ every: 'week', days: [4], at: '17:00' })).toBe(4);
    expect(month({ every: 'month', day: 1, at: '09:00' })).toBe(1);
    expect(month({ every: 'once', date: '2027-02-14', at: '09:00' })).toBe(1);
    const step = (agents: WorkflowStep['agents']): WorkflowStep => ({ title: 'x', agents, who: 'any', reads: 'conversation', text: 'x' });
    expect(questionsEachTime({})).toBe(1);
    expect(questionsEachTime({ steps: [step('all'), step(1)] })).toBe(4);
  });
});

describe('a result with nothing to tell', () => {
  it.each(['NOTHING NEW', 'Nothing new.', '**NOTHING NEW**', '\n\n> NOTHING NEW\n\nI looked at three pages.', '`NOTHING NEW`'])(
    'is %j',
    (text) => expect(isNothingNew(text)).toBe(true),
  );
  it.each(['', 'Nothing new: cycling.', 'There is nothing new.', 'The tickets are on sale.\nNOTHING NEW', 'NOTHING NEW since Monday, but one thing'])(
    'is not %j',
    (text) => expect(isNothingNew(text)).toBe(false),
  );
});

describe('times that were missed in a row', () => {
  it('count while the reason stays the same', () => {
    const line = (state: 'missed' | 'ready', why: string | null) => ({ state, why }) as const;
    expect(missedInARow([])).toBe(0);
    expect(missedInARow([line('missed', 'asleep'), line('missed', 'asleep'), line('missed', 'off')])).toBe(2);
    expect(missedInARow([line('missed', 'asleep'), line('ready', null), line('missed', 'asleep')])).toBe(1);
    expect(missedInARow([line('ready', null)])).toBe(0);
  });
});
