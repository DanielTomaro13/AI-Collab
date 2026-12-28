import { describe, expect, it } from 'vitest';
import type { SearchHit } from '../src/shared/search.js';
import { describeAge, describeWriter, formatWhen } from '../src/web/lib/find.js';
import { formatRelativeTime } from '../src/web/lib/format.js';

/** Just after midnight, where counting hours instead of days would go wrong. */
const NOW = new Date(2026, 2, 30, 0, 20).getTime();
const at = (day: number, hour: number, minute = 0) => new Date(2026, 2, day, hour, minute).getTime();

describe('headings of the list', () => {
  const age = (updatedAt: number, pinned = false) => describeAge({ updatedAt, pinned }, NOW);

  it('goes by days on the calendar', () => {
    expect(age(at(30, 0, 5))).toBe('Today');
    expect(age(at(29, 23, 50))).toBe('Yesterday');
    // The clocks change on this night in many countries, which makes a day of 23 hours.
    expect(age(at(29, 0))).toBe('Yesterday');
    expect(age(at(28, 23, 59))).toBe('Last 7 days');
    expect(age(at(23, 0))).toBe('Last 7 days');
    expect(age(at(22, 23, 59))).toBe('Earlier');
  });

  it('keeps pinned conversations together', () => {
    expect(age(at(2, 12), true)).toBe('Pinned');
  });
});

describe('what was found', () => {
  it('says when', () => {
    expect(formatWhen(at(30, 0, 5), NOW)).toMatch(/\d.05/);
    expect(formatWhen(at(29, 12), NOW)).toBe('Mar 29');
    expect(formatWhen(new Date(2024, 11, 3).getTime(), NOW)).toBe('Dec 3, 2024');
    expect(formatRelativeTime(new Date(2020, 11, 3).getTime())).toBe('Dec 3, 2020');
  });

  it('says who wrote it', () => {
    const writer = (hit: Partial<SearchHit>) =>
      describeWriter({ role: 'assistant', kind: 'reply', agentId: 'claude', stepRoleLabel: null, ...hit });
    expect(writer({ role: 'user', kind: 'prompt', agentId: null })).toBe('You');
    expect(writer({ role: 'user', kind: 'interjection', agentId: null })).toBe('Your note');
    expect(writer({ role: 'user', kind: 'prompt', agentId: null, team: 'Newsletter' })).toBe('You · Newsletter');
    expect(writer({})).toBe('Claude');
    expect(writer({ kind: 'relay_step', agentId: 'codex', stepRoleLabel: 'Editor' })).toBe('ChatGPT · Editor');
    expect(writer({ kind: 'team_converge' })).toBe('Claude · Team answer');
  });
});
