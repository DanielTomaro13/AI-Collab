import {
  deletedToo, MACHINE_LIMITS, MOMENTS_GO_TOO,
  type BackHere, type BackTo, type GoBack, type MachineView, type Moment, type Moments, type ProjectHere, type UndoBack, type WentBack,
} from '../../shared/machines.js';
import { formatMoment } from '../../shared/wording.js';
import { formatSize, plainLine } from './machines.js';
import { isInside } from './projects.js';
import { formatCount } from './work.js';

/** Going back to how a workspace was before a question: every word of it that the page itself says. */

// When

const DAY_MS = 24 * 60 * 60_000;
/** Then the name of a day says which one it was. A moment can be older. */
const NAMED_DAYS_MS = 6 * DAY_MS;

const isToday = (at: number, now: number): boolean => new Date(at).toDateString() === new Date(now).toDateString();
const dayOf = (at: number, now: number, weekday: 'short' | 'long'): string =>
  new Date(at).toLocaleDateString(undefined, now - at < NAMED_DAYS_MS ? { weekday } : { month: 'short', day: 'numeric' });

/** `at 2:02 PM`, `on Tuesday at 2:02 PM`, `on Dec 20 at 2:02 PM` */
export const atMoment = (at: number, now = Date.now()): string =>
  `${isToday(at, now) ? '' : `on ${dayOf(at, now, 'long')} `}at ${formatMoment(at, at)}`;
/** `2:02 PM`, `Tue, 2:02 PM`, `Dec 20, 2:02 PM` */
const momentOf = (at: number, now: number): string => `${isToday(at, now) ? '' : `${dayOf(at, now, 'short')}, `}${formatMoment(at, at)}`;

const asItWas = (at: number, now: number): string => `The workspace is as it was ${atMoment(at, now)}.`;
const willBe = (at: number, now: number): string => `The workspace will be as it was ${atMoment(at, now)}`;

// Before the second tap

/** Why nobody can go back to before an answer. */
export const NO_WAY_BACK: Record<Extract<BackHere, { why: string }>['why'], string> = {
  no_room: 'There was no room to keep how it was before this answer.',
  too_large: 'This workspace is too large to go back.',
  failed: 'How it was before this answer could not be kept.',
  gone: 'Going back to here is not possible any more.',
};

/** What a tap would do, and everything the owner reads before it. */
export interface Way {
  to: { to: string } | { undo: true };
  question: string;
  says: string[];
  yes: string;
  /** The question can be asked again after it. */
  canTryAgain: boolean;
}

/** To before an answer. A Relay goes back to before its question, because its answers belong together. */
export function wayBack(to: string, { at, answers, steps, isRelay, project, deletes }: BackTo, canTryAgain = false, now = Date.now()): Way {
  const takes = answers > 0 ? ` That takes back what ${formatCount(answers, 'answer')} did in it since${steps > 0 ? `: ${formatCount(steps, 'step')}` : ''}.` : '';
  return {
    to: { to },
    question: `Go back to before this ${isRelay ? 'question' : 'answer'}?`,
    says: [
      `${willBe(at, now)}.${takes}`,
      'It does not take back what was sent out or done on the internet, the files under “Made for you”, and what is written in this conversation.',
      ...(project ? [
        `What you applied to “${project.name}” on your Mac stays applied. What waits for you on the card stays too.`
          + (project.isAnew ? ` “${project.name}” goes in anew with your next question.` : ''),
      ] : []),
      ...(deletes === undefined ? [] : [`You took “${deletes}” out, so its copy is deleted before the next answer.`]),
      'How it is now is kept, so you can undo this.',
    ],
    yes: 'Go back',
    canTryAgain,
  };
}

export const wayToUndo = ({ at, answers }: UndoBack, now = Date.now()): Way => ({
  to: { undo: true },
  question: 'Undo going back?',
  says: [`${willBe(at, now)}, before you went back.${answers > 0 ? ` What ${formatCount(answers, 'answer')} did in it since is taken back.` : ''}`],
  yes: 'Undo',
  canTryAgain: false,
});

/** What the Mac would refuse anyway, so that nobody reads all of the above in vain. Null: it can be tried. */
export function whyNotNow({ state, bytes, work }: Pick<MachineView, 'state' | 'bytes' | 'work'>): string | null {
  if (state === 'working') return work ? 'An answer is being written. Stop it or wait for it.' : 'The app is looking for changes in this workspace. Try again in a moment.';
  if (state === 'off') return 'Switch the workspace on first.';
  return bytes > MACHINE_LIMITS.stateBytes ? `${NO_WAY_BACK.too_large} Start fresh gives you an empty one.` : null;
}

/** After it. */
export function sayWent(to: GoBack, { at, run }: WentBack, now = Date.now()): string {
  if ('undo' in to) return `Undone. ${asItWas(at, now)}`;
  return `${asItWas(at, now)}${to.again && !run ? ' The question was not asked again. Send it once more.' : ''}`;
}

export const TAKEN_BACK = 'Taken back. What it did in the workspace is not there any more.';

// On the page of the workspace

const LONGEST_TITLE = 80;
export function sayBefore({ title }: Pick<Moment, 'title'>): string {
  const line = plainLine(title);
  return `Before “${line.length > LONGEST_TITLE ? `${line.slice(0, LONGEST_TITLE).trimEnd()}…` : line}”`;
}
/** `today, 2:02 PM` */
export const sayWhen = (at: number, now = Date.now()): string => (isToday(at, now) ? `today, ${formatMoment(at, now)}` : momentOf(at, now));
export const sayWentBack = (at: number, now = Date.now()): string => `You went back ${atMoment(at, now)}.`;

/** One line for all of them. */
export function describeMoments({ list, wentBackAt }: Moments, now = Date.now()): string {
  const [last] = list;
  if (last) return `${formatCount(list.length, 'moment')}, ${list.length === 1 ? '' : 'the last '}from ${momentOf(last.at, now)}`;
  return wentBackAt === undefined ? 'Nothing yet' : sayWentBack(wentBackAt, now);
}

export const sayMomentsTake = (bytes: number): string => `The moments you can go back to take up to ${formatSize(bytes)} more.`;
export const sayBaseTakes = ({ name, keptBytes }: Pick<ProjectHere, 'name' | 'keptBytes'>): string =>
  `What the app keeps to compare “${name}” takes ${formatSize(keptBytes)}.`;

// What else goes with the workspace

/** Whether anything is kept of how it was before. */
export const hasSome = (moments: Moments | undefined): boolean => moments !== undefined && (moments.list.length > 0 || moments.undo !== undefined || moments.bytes > 0);

interface Along {
  project?: ProjectHere;
  moments?: Moments;
}
/** Added to "Start fresh?". Empty: nothing. */
export function sayFreshToo({ project, moments }: Along): string {
  const says: string[] = [];
  if (project && (isInside(project) || project.state === 'lost')) says.push(`A new copy of “${project.name}” goes in with your next question.`);
  if (project && isInside(project)) says.push('Changes that are only in the workspace are gone. Those on the card stay.');
  if (hasSome(moments)) says.push(MOMENTS_GO_TOO);
  return says.join(' ');
}
/** Added to "Delete this workspace?". Empty: nothing. */
export const sayDeleteToo = ({ project, moments }: Along): string =>
  deletedToo({ projects: project && isInside(project) ? [project.name] : [], hasMoments: hasSome(moments) });
