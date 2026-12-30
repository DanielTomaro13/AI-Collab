import type { AccessOverview, RunCeiling } from '../../shared/access.js';
import { LIBRARY_LIMITS, withNote, type LibraryEntry } from '../../shared/library.js';
import { needsFolder, needsWeb, nextTimes, SCHEDULE_LIMITS, type ScheduledTask, type TimeRule } from '../../shared/schedules.js';
import { costsMoney } from '../../shared/linked.js';
import { splitMentions } from '../../shared/mentions.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { CONNECT_COMMAND } from './connections.js';
import { wishName } from './library.js';
import { shorten } from './saved-teams.js';

const MORNING: TimeRule = { every: 'day', at: '07:00' };

/** What the sheet begins with when nothing was typed yet. Web search and a folder are for the owner to switch on. */
export function newTask(from: { entry?: LibraryEntry; question?: string }, zone: string): ScheduledTask {
  const { entry } = from;
  const { agents, words: question } = splitMentions(from.question ?? '');
  const own = {
    zone,
    question: question.trim(),
    who: agents,
    web: false,
    projectId: null,
  };
  if (!entry) {
    return {
      ...own,
      title: shorten(question, 40),
      ask: 'What should it do each time?',
      text: '',
      needs: [],
      rule: MORNING,
      usefulMinutes: 300,
      tell: 'always',
      remembers: 1,
      prefer: [],
    };
  }
  const { title, ask, text, steps, needs, prefer, speed, schedule } = entry.item;
  return {
    ...own,
    title,
    ask,
    text: withNote(text, entry.note),
    ...(steps ? { steps: steps.map((step) => ({ ...step, text: withNote(step.text, entry.note) })) } : {}),
    needs,
    rule: schedule?.rule ?? MORNING,
    usefulMinutes: Math.max(schedule?.usefulMinutes ?? 300, SCHEDULE_LIMITS.usefulMinutes),
    tell: schedule?.tell ?? 'always',
    remembers: schedule?.remembers ?? 1,
    prefer,
    ...(speed ? { speed } : {}),
  };
}

type Words = Pick<ScheduledTask, 'ask' | 'text' | 'steps' | 'needs'>;

const readWords = ({ text, steps = [] }: Words): string => JSON.stringify([text, ...steps.map((step) => [step.title, step.text])]);

/** What the ready-made one says by now, when the task says something else. */
export function newerWords(task: ScheduledTask, original: LibraryEntry | undefined): Words | null {
  if (!original) return null;
  const { ask, text, steps, needs } = newTask({ entry: original }, task.zone);
  const now = { ask, text, steps, needs };
  return readWords(now) === readWords(task) ? null : now;
}

/** Those who cost money here. A task only uses the plans. */
export const paidAgents = (providers: readonly ProviderHealth[]): ProviderId[] =>
  providers.filter(costsMoney).map(({ provider }) => provider);

/** Whether somebody who may do the task could search the web or read files. */
export function canAnyone(what: 'web' | 'files', task: ScheduledTask, access: AccessOverview, paid: readonly ProviderId[]): boolean {
  return access.agents.some(
    ({ provider, limit, supported }) =>
      limit[what] && supported[what] && !paid.includes(provider) && (task.who.length === 0 || task.who.includes(provider)),
  );
}

/** What each agent may use for this task, as the sheet says it. */
export function ceilingOf(task: ScheduledTask, access: AccessOverview): RunCeiling {
  return Object.fromEntries(
    access.agents.map(({ provider, limit, supported }) => [
      provider,
      {
        web: task.web && limit.web && supported.web,
        files: task.projectId !== null && limit.files && supported.files,
        changes: false,
        // The Mac takes away what this agent may not use.
        ...(task.connections ? { connections: task.connections } : {}),
      },
    ]),
  );
}

/** What the task needs and does not have. Shown all the time, because it holds up the buttons. */
export function missingNeed(task: ScheduledTask): string | null {
  if (needsWeb(task) && !task.web) return 'It needs web search.';
  if (needsFolder(task) && task.projectId === null) return 'It needs a project folder.';
  const wish = task.connections ? undefined : task.needs.find((need) => need.startsWith('connection:'));
  return wish ? `It needs ${wishName(wish)}. You connect it on your Mac, with ${CONNECT_COMMAND}, and choose it here.` : null;
}

/** What has to be typed or chosen before it can be saved, and the field where that is. */
export function draftProblem(task: ScheduledTask, now = Date.now()): { field: 'title' | 'question' | 'when'; words: string } | null {
  const { title, question, ask, rule, zone } = task;
  if (!title.trim()) return { field: 'title', words: 'Give it a name.' };
  if (!question.trim()) return { field: 'question', words: `Answer this first: ${ask}` };
  if (question.length > SCHEDULE_LIMITS.question) return { field: 'question', words: 'This text is too long. 4,000 characters are possible.' };
  const when = whenProblem(rule, zone, now);
  return when ? { field: 'when', words: when } : null;
}

/** Why a task would never come at these times. */
export function whenProblem(rule: TimeRule, zone: string, now = Date.now()): string | null {
  if (rule.every === 'week' && rule.days.length === 0) return 'Choose at least one day.';
  return nextTimes(rule, zone, now, 1).length === 0 ? 'This time is over. Choose another one.' : null;
}

export const MAX_TITLE = LIBRARY_LIMITS.title;
