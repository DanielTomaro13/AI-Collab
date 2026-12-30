import { describe, expect, it } from 'vitest';
import {
  becauseOf,
  LIBRARY_CODES,
  LOCK_SCREEN,
  sayFewer,
  sayProblem,
  sayShortened,
  sayStuck,
  shortProblem,
  type LibraryCode,
  type WordFacts,
} from '../src/shared/library-words.js';

const SENTENCES: Record<LibraryCode, [facts: WordFacts, sentence: string]> = {
  asleep: [{}, 'Your Mac was asleep at this time.'],
  off: [{}, 'Your Mac was off, or nobody had signed in.'],
  not_running: [{}, 'AI-Collab was not running on your Mac.'],
  updating: [{}, 'AI-Collab was being updated just then.'],
  offline: [{}, 'Your Mac had no internet connection.'],
  busy: [{}, 'Another answer was still being written there.'],
  limit: [{ agent: 'Claude', until: '9:52' }, 'Claude is at its limit until 9:52. It runs then.'],
  signed_out: [{ agent: 'Claude' }, 'Claude is signed out on your Mac. Sign in again, then it goes on.'],
  left_for_you: [{}, 'Your plans are more than 85% used. The rest is left for you.'],
  daily_limit: [{}, 'Your scheduled tasks have used their 30 questions for one day.'],
  agent_failed: [{ agent: 'Claude' }, 'Claude did not answer, and no other agent could step in.'],
  cut_off: [{}, 'AI-Collab was stopped twice in the middle of it.'],
  restored: [{}, 'An older backup was restored.'],
  stopped: [{}, 'You stopped it.'],
  paused_by_you: [{}, 'You paused it.'],
  not_allowed: [{ need: 'web search' }, 'This task needs web search, and it is switched off now.'],
  folder_gone: [{}, 'Paused, because its folder is not there any more.'],
  failed_3: [
    { last: 'You stopped it.' },
    'Paused, because it did not work three times in a row: You stopped it.',
  ],
  not_read: [{}, 'Paused, because you have not opened the last 10 results.'],
  conversation_gone: [{}, 'Paused, because you put its conversation away. Switch it on again for a new one.'],
  device_signed_out: [{}, 'Paused, because the device that switched it on was signed out.'],
  changed_elsewhere: [{}, 'This was changed on another device a moment ago. Here is the newer version.'],
  nobody_ready: [{}, 'No agent is ready to answer.'],
  too_few_agents: [
    { title: 'Fresh ideas', need: '2 agents', agent: 'Claude' },
    'Fresh ideas needs 2 agents. Only Claude can answer now.',
  ],
  still_working: [{ title: 'Two readers' }, 'Two readers is still at work here.'],
  too_long: [{}, 'This text is too long. 4,000 characters are possible.'],
  too_long_together: [{ title: 'Editor' }, 'Editor and these skills are too long together. Take one off.'],
  too_many_skills: [{}, '2 skills can be on at once. Take one off first.'],
  title_taken: [{ title: 'Editor' }, '"Editor" is taken already. Choose another name.'],
  too_many_items: [{}, 'You can keep 100 of these. Delete one you do not need any more.'],
  too_many_tasks: [{}, 'You can have 10 tasks switched on. Pause one first.'],
  step_order: [{}, 'A step can only read steps before it.'],
  gone: [{}, 'This is not in your library any more.'],
};

describe('what the app says when something does not work', () => {
  it('says of a task with a connection that it waits for a new yes', () => {
    expect(sayProblem('device_signed_out', { need: 'a connection' })).toBe(
      'Paused, because the device that switched it on was signed out. It uses a connection, so it waits for a new yes from you.',
    );
    expect(sayProblem('restored', { need: 'a connection' })).toBe('An older backup was restored. It uses a connection, so it waits for a new yes from you.');
  });

  it('names the agent that a task waits for', () => {
    expect(sayProblem('nobody_ready', { agent: 'Study' })).toBe('Study is not ready to answer.');
  });

  it.each(LIBRARY_CODES)('%s', (code) => {
    const [facts, sentence] = SENTENCES[code];
    expect(sayProblem(code, facts)).toBe(sentence);
  });

  it('is a whole sentence without any facts as well, and never shows a code', () => {
    for (const code of LIBRARY_CODES) {
      for (const text of [sayProblem(code), `x ${becauseOf(code)}.`, `x ${shortProblem(code)}.`]) {
        expect(text, code).toMatch(/\.$/);
        expect(text, code).not.toMatch(/undefined|null|_|  |\.\.|: *$/);
      }
    }
    expect(sayProblem('limit', { agent: 'Grok' })).toBe('Grok is at its limit. It runs when that is over.');
    expect(sayProblem('failed_3')).toBe('Paused, because it did not work three times in a row.');
    expect(sayProblem('too_long_together')).toBe('These skills are too long together. Take one off.');
    expect(sayProblem('too_long', { max: 500 })).toBe('This text is too long. 500 characters are possible.');
  });

  it('names the reason in a line of the history as well, also when the task was paused', () => {
    const reasons = LIBRARY_CODES.slice(0, LIBRARY_CODES.indexOf('changed_elsewhere'));
    expect(reasons.filter((code) => shortProblem(code) === 'did not work')).toEqual([]);
    expect(shortProblem('paused_by_you')).toBe('paused by you');
    expect(becauseOf('folder_gone')).toBe('its folder is not there any more');
  });

  it('is plain for a code that a later version has stored, also one that every object knows', () => {
    for (const code of ['from_later', 'toString', '__proto__']) {
      expect(sayProblem(code)).toBe('Something went wrong on your Mac.');
      expect(becauseOf(code)).toBe('something went wrong on your Mac');
      expect(shortProblem(code)).toBe('did not work');
    }
  });

  it('says where a workflow stopped and what stays', () => {
    expect(sayStuck(2, 3, 'Grok is at its limit until 9:52.')).toBe(
      'Stopped at step 2 of 3: Grok is at its limit until 9:52.',
    );
    expect(sayFewer(1, 2, 'Grok did not start on your Mac.')).toBe('Only 1 of 2 answered here. Grok did not start on your Mac.');
    expect(sayShortened(['Read', 'Check'])).toBe(
      'Too long to finish in one piece: only the start and the end of "Read" and "Check" could be passed on.',
    );
  });
});

describe('what a lock screen says', () => {
  it('is one of these sentences', () => {
    expect([
      LOCK_SCREEN.taskReady('6:50'),
      LOCK_SCREEN.taskMissed('6:50', 'asleep'),
      LOCK_SCREEN.tasksMissed(3, 'asleep'),
      LOCK_SCREEN.tasksReady(1),
      LOCK_SCREEN.tasksReady(5),
      LOCK_SCREEN.alwaysAsleep('6:50'),
      LOCK_SCREEN.taskPaused,
      LOCK_SCREEN.tasksPaused(4),
      LOCK_SCREEN.workflowReady,
      LOCK_SCREEN.workflowStuck,
    ]).toEqual([
      'Your 6:50 task is ready.',
      'Your 6:50 task did not run, because your Mac was asleep.',
      '3 of your tasks did not run, because your Mac was asleep.',
      'Your Mac is awake again. A task is ready.',
      'Your Mac is awake again. 5 tasks are ready.',
      'Your Mac is always asleep at 6:50. Tap to choose another time.',
      'A scheduled task was paused. Tap to see why.',
      '4 of your tasks were paused. Tap to see why.',
      'Your workflow is ready.',
      'Your workflow stopped. Tap to go on.',
    ]);
  });
});
