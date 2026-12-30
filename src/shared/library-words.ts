import { LIBRARY_LIMITS } from './library.js';
import { SCHEDULE_LIMITS } from './schedules.js';
import { joinNames } from './wording.js';

/** What a sentence is filled with. Times come in words, in the zone of whoever reads them. */
export interface WordFacts {
  /** The name of an agent, as the user knows it. */
  agent?: string;
  until?: string;
  /** The title of a thing from the library. */
  title?: string;
  /** What is needed and switched off. */
  need?: string;
  /** Characters that are possible. */
  max?: number;
  /** The sentence of the last problem. */
  last?: string;
}

interface Words {
  /** The whole sentence in the app. */
  say: (facts: WordFacts) => string;
  /** Goes on after "because", also on a lock screen. Never names anything of the user. */
  because?: string;
  /** A few words for a line of the history. */
  short?: string;
}

/** For a time that was still waiting when its task was paused. */
const TASK_PAUSED = { because: 'the task was paused', short: 'task paused' };

/** Goes on after the reason: a yes to connections has ended with it. */
const waitsForYes = (need?: string): string => (need ? ` It uses ${need}, so it waits for a new yes from you.` : '');

const PROBLEMS = {
  // A time that did not run, or not yet
  asleep: { say: () => 'Your Mac was asleep at this time.', because: 'your Mac was asleep', short: 'Mac asleep' },
  off: {
    say: () => 'Your Mac was off, or nobody had signed in.',
    because: 'your Mac was off',
    short: 'Mac off',
  },
  not_running: {
    say: () => 'AI-Collab was not running on your Mac.',
    because: 'AI-Collab was not running on your Mac',
    short: 'AI-Collab not running',
  },
  updating: {
    say: () => 'AI-Collab was being updated just then.',
    because: 'AI-Collab was being updated',
    short: 'during an update',
  },
  offline: {
    say: () => 'Your Mac had no internet connection.',
    because: 'your Mac had no internet connection',
    short: 'no internet',
  },
  busy: {
    say: () => 'Another answer was still being written there.',
    because: 'another answer was still being written',
    short: 'another answer was being written',
  },
  limit: {
    say: ({ agent = 'The agent', until }) =>
      `${agent} is at its limit${until ? ` until ${until}` : ''}. It runs ${until ? 'then' : 'when that is over'}.`,
    because: 'your agents were at their limits',
    short: 'at a limit',
  },
  signed_out: {
    say: ({ agent = 'The agent' }) => `${agent} is signed out on your Mac. Sign in again, then it goes on.`,
    because: 'no agent was signed in',
    short: 'signed out',
  },
  left_for_you: {
    say: () => 'Your plans are more than 85% used. The rest is left for you.',
    because: 'your plans were more than 85% used',
    short: 'the rest was left for you',
  },
  daily_limit: {
    say: () => `Your scheduled tasks have used their ${SCHEDULE_LIMITS.questionsPerDay} questions for one day.`,
    because: `the ${SCHEDULE_LIMITS.questionsPerDay} questions for one day were used`,
    short: 'questions of the day used',
  },
  agent_failed: {
    say: ({ agent = 'The agent' }) => `${agent} did not answer, and no other agent could step in.`,
    because: 'no agent answered',
    short: 'no answer',
  },
  cut_off: {
    say: () => 'AI-Collab was stopped twice in the middle of it.',
    because: 'AI-Collab was stopped in the middle of it',
    short: 'cut off',
  },
  restored: {
    say: ({ need }) => `An older backup was restored.${waitsForYes(need)}`,
    because: 'an older backup was restored',
    short: 'older backup restored',
  },
  stopped: { say: () => 'You stopped it.', because: 'you stopped it', short: 'stopped' },

  // A task that is paused
  paused_by_you: { say: () => 'You paused it.', because: 'you paused it', short: 'paused by you' },
  not_allowed: {
    say: ({ need = 'web search' }) => `This task needs ${need}, and it is switched off now.`,
    because: 'something it needs is switched off',
    short: 'not allowed now',
  },
  folder_gone: {
    say: () => 'Paused, because its folder is not there any more.',
    because: 'its folder is not there any more',
    short: 'folder gone',
  },
  failed_3: {
    say: ({ last }) => `Paused, because it did not work three times in a row${last ? `: ${last}` : '.'}`,
    ...TASK_PAUSED,
  },
  not_read: { say: () => 'Paused, because you have not opened the last 10 results.', ...TASK_PAUSED },
  conversation_gone: {
    say: () => 'Paused, because you put its conversation away. Switch it on again for a new one.',
    ...TASK_PAUSED,
  },
  device_signed_out: {
    say: ({ need }) => `Paused, because the device that switched it on was signed out.${waitsForYes(need)}`,
    because: 'the device was signed out',
    short: 'device signed out',
  },

  // What cannot be done
  changed_elsewhere: {
    say: () => 'This was changed on another device a moment ago. Here is the newer version.',
  },
  nobody_ready: { say: ({ agent }) => (agent ? `${agent} is not ready to answer.` : 'No agent is ready to answer.'), because: 'no agent was ready', short: 'no agent ready' },
  too_few_agents: {
    say: ({ title = 'This workflow', need = 'more agents', agent = 'one' }) => `${title} needs ${need}. Only ${agent} can answer now.`,
  },
  still_working: { say: ({ title = 'A workflow' }) => `${title} is still at work here.` },
  too_long: {
    say: ({ max = LIBRARY_LIMITS.own }) => `This text is too long. ${max.toLocaleString('en-US')} characters are possible.`,
  },
  too_long_together: {
    say: ({ title }) =>
      title
        ? `${title} and these skills are too long together. Take one off.`
        : 'These skills are too long together. Take one off.',
  },
  too_many_skills: {
    say: () => `${LIBRARY_LIMITS.skills} skills can be on at once. Take one off first.`,
  },
  title_taken: {
    say: ({ title }) => (title ? `"${title}" is taken already. Choose another name.` : 'This name is taken. Choose another one.'),
  },
  too_many_items: {
    say: () => `You can keep ${LIBRARY_LIMITS.items} of these. Delete one you do not need any more.`,
  },
  too_many_tasks: {
    say: () => `You can have ${SCHEDULE_LIMITS.on} tasks switched on. Pause one first.`,
  },
  step_order: { say: () => 'A step can only read steps before it.' },
  gone: { say: () => 'This is not in your library any more.' },
} satisfies Record<string, Words>;

/** The codes are what is stored. */
export type LibraryCode = keyof typeof PROBLEMS;
export const LIBRARY_CODES = Object.keys(PROBLEMS) as LibraryCode[];

const wordsFor = (code: string): Words | undefined => (Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code as LibraryCode] : undefined);

/** The sentence in the app. A code of a later version is only told as what it is: something that went wrong. */
export const sayProblem = (code: string, facts: WordFacts = {}): string =>
  wordsFor(code)?.say(facts) ?? 'Something went wrong on your Mac.';

/** Goes on after "because". */
export const becauseOf = (code: string): string => wordsFor(code)?.because ?? 'something went wrong on your Mac';

export const shortProblem = (code: string): string => wordsFor(code)?.short ?? 'did not work';

/** "Stopped at step 2 of 3: Grok is at its limit until 9:52." */
export const sayStuck = (step: number, of: number, problem: string): string =>
  `Stopped at step ${step} of ${of}: ${problem.replace(/\.$/, '')}.`;

/** Some of those who did a step each alone did not answer, and it went on without them. */
export const sayFewer = (answered: number, asked: number, problem: string): string =>
  `Only ${answered} of ${asked} answered here. ${problem}`;

/** Something a later step had to read was too long to be passed on whole. */
export const sayShortened = (titles: readonly string[]): string =>
  `Too long to finish in one piece: only the start and the end of ${joinNames(titles.map((title) => `"${title}"`))} could be passed on.`;

/**
 * What a phone shows on its lock screen. It never holds a title, a question or an answer. `at` is the
 * time of the task in words.
 */
export const LOCK_SCREEN = {
  taskReady: (at: string) => `Your ${at} task is ready.`,
  taskMissed: (at: string, code: string) => `Your ${at} task did not run, because ${becauseOf(code)}.`,
  tasksMissed: (count: number, code: string) => `${count} of your tasks did not run, because ${becauseOf(code)}.`,
  tasksReady: (count: number) =>
    count === 1
      ? 'Your Mac is awake again. A task is ready.'
      : `Your Mac is awake again. ${count} tasks are ready.`,
  alwaysAsleep: (at: string) => `Your Mac is always asleep at ${at}. Tap to choose another time.`,
  taskPaused: 'A scheduled task was paused. Tap to see why.',
  tasksPaused: (count: number) => `${count} of your tasks were paused. Tap to see why.`,
  workflowReady: 'Your workflow is ready.',
  workflowStuck: 'Your workflow stopped. Tap to go on.',
} as const;
