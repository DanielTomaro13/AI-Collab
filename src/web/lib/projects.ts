import { allowChangesCommand, type AccessOverview, type RunAccessSnapshot } from '../../shared/access.js';
import { endedEarly } from '../../shared/again.js';
import { CHANGE_LIMITS, type FileReason, type NotCopied, type Tried } from '../../shared/changes.js';
import {
  NOTHING_ASKED, projectMissingWords,
  type AnswerProject, type ChangeProject, type MachineStep, type ProjectChoice, type ProjectHere, type ProjectLook, type ProjectOffer,
} from '../../shared/machines.js';
import type { AgentMap, MessageRecord, ProviderId, RunRecord } from '../../shared/types.js';
import { agentName, formatMoment, joinNames } from '../../shared/wording.js';
import { typeOfFile } from './api-machines.js';
import { REASON_WORDS } from './changes.js';
import { plainLine } from './machines.js';
import { formatCount } from './work.js';

/**
 * A sentence with names of files or a command in it. They come out of a folder or a workspace, so they stand apart: whatever
 * signs are in them, they stay names.
 */
export type Words = readonly (string | { code: string })[];
const code = (text: string) => ({ code: plainLine(text) });
/** For a place that takes one text only, such as the name of a button. */
export const textOf = (words: Words): string => words.map((part) => (typeof part === 'string' ? part : part.code)).join('');

const one = (count: number, single: string, several: string): string => (count === 1 ? single : several);

// What goes in, and what stays out

export const ADD_FOLDER_COMMAND = 'npm run projects -- add <folder>';

/** `8.3 MB`, `900 KB`. In the measure of the limits, so that 200 MB is what the limit means by it. */
export function formatBytes(bytes: number): string {
  if (bytes < 999_500) return `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1000)).toLocaleString('en-US')} KB`;
  const all = bytes / 1_000_000;
  return `${all < 9.95 ? Number(all.toFixed(1)) : Math.round(all).toLocaleString('en-US')} MB`;
}

export const countOut = ({ counts }: NotCopied): number => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** So many folders are called by their name. */
const NAMED = 3;

/** `3 files that may hold passwords or keys, node_modules, 2 links`. Null: nothing stays out. */
export function sayStaysOut(leftOut: NotCopied): Words | null {
  const { files, counts } = leftOut;
  const of = (...why: FileReason[]): number => why.reduce((sum, each) => sum + (counts[each] ?? 0), 0);
  const secrets = of('secret_name', 'secret_text');
  const folders = [...new Set(files.filter(({ why }) => why === 'tool_folder').map(({ path }) => path.replace(/\/+$/, '').split('/').at(-1)!))];
  const inFolders = of('tool_folder');
  const links = of('link');
  const others = countOut(leftOut) - secrets - inFolders - links;
  const parts: (string | { code: string })[] = [];
  if (secrets > 0) parts.push(one(secrets, '1 file that may hold a password or key', `${formatCount(secrets, 'file')} that may hold passwords or keys`));
  parts.push(...folders.slice(0, NAMED).map(code));
  if (folders.length > NAMED) parts.push(formatCount(folders.length - NAMED, 'more folder'));
  else if (folders.length === 0 && inFolders > 0) parts.push(`${formatCount(inFolders, 'folder')} that ${one(inFolders, 'a tool fills', 'tools fill')}`);
  if (links > 0) parts.push(formatCount(links, 'link'));
  if (others > 0) parts.push(formatCount(others, parts.length > 0 ? 'other file' : 'file'));
  return parts.length === 0 ? null : parts.flatMap((part, i) => (i === 0 ? [part] : [', ', part]));
}

/** `3 files that the Finder hides, such as .github/workflows/test.yml`. They go in with the others. */
export function sayDotted({ files, some }: NonNullable<ProjectOffer['dotted']>): Words {
  if (files === 1) return [code(some[0]!), ', which the Finder hides'];
  return [`${formatCount(files, 'file')} that the Finder hides, such as `, code(some[0]!)];
}

/** Why the folder cannot go in, before anybody is asked for a yes. */
export function sayCannot({ name, no, leftOut, media }: ProjectOffer): string | null {
  if (!no) return null;
  if (no === 'gone') return 'Not found on the Mac any more.';
  if (no === 'too_large') {
    const { copyFiles, copyBytes } = CHANGE_LIMITS;
    return `“${name}” is too large. At most ${copyFiles.toLocaleString('en-US')} files and ${copyBytes / 1_000_000} MB go in. Add a part of it on your Mac:`;
  }
  const count = countOut(leftOut) + media.files;
  const stays = count === 0 ? 'There is no file in it.' : one(count, 'Its only file stays out.', `All ${count.toLocaleString('en-US')} files stay out.`);
  return `Nothing in “${name}” can go in. ${stays}`;
}

/** Of those who may use the workspace but may not read files. */
export function sayWithout(agents: readonly ProviderId[]): string | null {
  if (agents.length === 0) return null;
  return `${joinNames(agents.map(agentName))} ${one(agents.length, 'answers', 'answer')} without the workspace then. You have not let ${one(agents.length, 'it', 'them')} read files.`;
}

// How it stands

/** A folder that was chosen for a conversation that has not begun. */
export const asWanted = ({ project, suggests, name }: ProjectChoice & { name: string }): ProjectHere => ({
  project, name, suggests, state: 'wanted', isUnseen: false, keptBytes: 0,
});

/** How it stands after a tap that worked, until the Mac says it itself. */
export function withChange(here: ProjectHere, { suggests = here.suggests, bring, over, putAgain }: ChangeProject): ProjectHere {
  const wish = { bring: here.wish?.bring ?? false, over: here.wish?.over ?? [], ...(bring === undefined ? {} : { bring }), ...(over === undefined ? {} : { over }) };
  return { ...here, suggests, ...(bring === undefined && over === undefined ? {} : { wish }), ...(putAgain ? { state: 'wanted' as const } : {}) };
}

/** `In since 2:02 PM · 412 files.` */
export function sayWhere(here: ProjectHere): string {
  switch (here.state) {
    case 'wanted':
      return 'Goes in with your next question.';
    case 'in':
      return here.putIn ? `In since ${formatMoment(here.putIn.at)} · ${formatCount(here.putIn.files, 'file')}.` : 'It is in the workspace.';
    case 'lost':
      return projectMissingWords(here.name, 'lost').replace(` ${NOTHING_ASKED}`, '');
    case 'out':
      return sayOut(here.name);
  }
}
/** A folder was picked, and then nobody said yes to it. */
export const sayNotIn = (name: string): string => `“${name}” stays out, because you have not said yes to it.`;
export const sayOut = (name: string): string => `“${name}” is out. What was said here stays.`;

/** Something of the project could still be there, so taking it out takes a second tap. */
export const isInside = ({ state, putIn }: ProjectHere): boolean => state === 'in' || putIn !== undefined;

/** Whether an AI may work where this project is or was. The Mac decides it again. */
export const mayWorkThere = (agent: ProviderId, here: ProjectHere | null | undefined, access: AccessOverview | null): boolean =>
  !here || access === null || access.agents.some(({ provider, limit }) => provider === agent && limit.files);

/** For somebody who was asked and has to answer without the workspace. */
export function sayNotThere(agents: readonly ProviderId[], { name, state }: ProjectHere): string | null {
  if (agents.length === 0) return null;
  if (state === 'wanted') return sayWithout(agents);
  const names = joinNames(agents.map(agentName));
  const answers = `${names} ${one(agents.length, 'answers', 'answer')} without the workspace.`;
  const them = agents.length === 1 ? names : 'them';
  return state === 'out'
    ? `${answers} “${name}” was in it, and you have not let ${them} read files. Start fresh lets ${one(agents.length, 'it', 'them')} in.`
    : `${answers} “${name}” is in it, and you have not let ${them} read files.`;
}

/** The same for answers that are there already, by run. The Mac has written it down with the run. */
export const whyWithout = (runs: readonly RunRecord[]): ReadonlyMap<string, AgentMap<string>> =>
  new Map(runs.flatMap(({ id, configSnapshot }) => {
    const words = configSnapshot?.withoutMachine as AgentMap<string> | undefined;
    return words ? [[id, words] as const] : [];
  }));

// Changed on the Mac meanwhile

export const sayOnMac = (changed: number): string => `${formatCount(changed, 'file')} changed on your Mac since the copy went in.`;
export const BROUGHT_LATER = 'What has changed until then goes in with your next question.';
export const sayBoth = (path: string): Words => [code(path), ' was changed on your Mac and in the workspace. It stays as the AI has it.'];
/** While the owner is asked whether to take it all the same. */
export const sayWhich = (path: string): Words => [code(path)];
export const sayTaken = (path: string): Words => [code(path), ' from your Mac goes in with your next question.'];

// What was tried

/** Longer commands are cut. The whole one stands among the steps. */
const LONGEST_COMMAND = 300;

/** What the workspace says about itself. Nobody has proved it, so it never gets a tick. */
export function sayTried(tried: Tried | null): Words {
  if (!tried) return ['Not tried.'];
  if (!tried.isAfter) return ['Not tried since the last change.'];
  const at = formatMoment(tried.at);
  const line = plainLine(tried.command);
  const command = { code: line.length > LONGEST_COMMAND ? `${line.slice(0, LONGEST_COMMAND)}…` : line };
  const ended = {
    well: ` ended well at ${at}, after the last change.`,
    error: ` ended with ${tried.code === null ? 'an error' : `error ${tried.code}`} at ${at}.`,
    unknown: ` ran at ${at}. How the test itself ended is not known.`,
  }[tried.end];
  const { others } = tried;
  return ['The workspace reports: ', command, ended, ...(others > 0 ? [` It ran with ${formatCount(others, 'file')} that ${one(others, 'is', 'are')} not in this list.`] : [])];
}

// What the last look found

export interface Staying {
  /** New pictures, which can only be saved. */
  pictures: string[];
  /** One line each. */
  others: Words[];
  /** So many more have no line. */
  more: number;
}
export function sortStaying({ stays, moreStay }: Pick<ProjectLook, 'stays' | 'moreStay'>): Staying {
  const isPicture = ({ path, why, isNew }: ProjectLook['stays'][number]) => isNew && why === 'not_text' && typeOfFile(path).startsWith('image/');
  return {
    pictures: stays.filter(isPicture).map(({ path }) => path),
    others: stays.filter((each) => !isPicture(each)).map(({ path, why }) =>
      why === 'protected'
        ? [code(path), ' can only be changed by you.']
        // Here it can be anything but a new picture.
        : [code(path), ` stayed in the workspace. ${why === 'not_text' ? 'It is not a text file.' : REASON_WORDS[why]}`]),
    more: moreStay,
  };
}
export const sayPictures = (count: number): string =>
  one(count, '1 picture is new.', `${formatCount(count, 'picture')} are new. Save them one by one.`);
export const sayIgnored = (count: number): string => `${formatCount(count, 'file')} that Git ignores stayed there.`;

type Held = ProjectLook['held'][number];

/** What has to be done first. */
export interface HeldBack {
  words: string;
  /** To type on the Mac. */
  command?: string;
  /** It is decided under "Your AIs". */
  isLimit?: true;
  /** The switch "Suggest file changes" is all that is in the way. */
  isSwitch?: true;
}
/** Why what was held back does not come yet. Null: nothing stands in its way any more, so it is worth another look. */
export function sayHeld({ agent, files, why }: Held, here: Pick<ProjectHere, 'name' | 'suggests' | 'project'>, access: AccessOverview | null): HeldBack | null {
  const project = access?.projects.find(({ id }) => id === here.project);
  const changed = `${formatCount(files, 'file')} changed in the workspace. ${one(files, 'It stays', 'They stay')} there, because`;
  // Whatever it was held for at first, this is what the owner has to do now.
  // As long as the folder is closed there, the switch for the suggestions cannot be moved.
  if (project && !project.changes) return { words: `${changed} “${here.name}” is closed for changes. Allow it on the Mac:`, command: allowChangesCommand(here.name) };
  if (!here.suggests) return { words: `${changed} Suggest file changes is off.`, isSwitch: true };
  const isAllowed = access?.agents.find(({ provider }) => provider === agent)?.limit.changes ?? why !== 'agent';
  if (isAllowed) return null;
  return {
    words: `${agentName(agent)} changed ${formatCount(files, 'file')} in the workspace. You have not let it suggest changes, so ${one(files, 'it stays', 'they stay')} there.`,
    isLimit: true,
  };
}

export const sayNotTaken = (count: number): string =>
  `${formatCount(count, 'change')} that you did not take ${one(count, 'is', 'are')} still in the workspace.`;
export const sayUnseen = (name: string): string => `What changed in “${name}” was not looked at yet.`;
export const sayMostGone = (name: string): string => `Most of “${name}” is gone in the workspace, so nothing is suggested.`;

/** `waiting`: what was chosen has to fit beside so many files that wait on the card. */
export function sayTooMany(files: number, waiting = 0): string {
  if (waiting > 0) {
    return `This does not fit beside the ${formatCount(waiting, 'file')} to look at above. Decide about ${one(waiting, 'it', 'them')} first, or choose a smaller part:`;
  }
  if (files <= CHANGE_LIMITS.files) return `${formatCount(files, 'file')} changed. That is too much text for one look. Choose a part:`;
  return `${files.toLocaleString('en-US')} files changed. At most ${CHANGE_LIMITS.files} go into one look. Choose a part:`;
}
export const sayMoreFolders = (count: number): string => `${formatCount(count, 'more folder')} ${one(count, 'comes', 'come')} when you are through with these.`;
/** One part that is too large by itself is split by the next look. Several have to fit together. */
export const fitsOneLook = (parts: readonly { files: number }[]): boolean =>
  parts.length === 1 || (parts.length > 1 && parts.reduce((sum, { files }) => sum + files, 0) <= CHANGE_LIMITS.files);

// At an answer

/** The copy is gone with the workspace. Another try only helps after it was put in again. */
export const isLost = (words: string): boolean => words.startsWith(projectMissingWords('', 'lost').split('“')[0]!);

export const sayTakenOut = ({ name }: Pick<AnswerProject, 'name'>): string => `You took “${name}” out of the workspace.`;

/** Whether anything can be different in the workspace after these. */
export const hasChanged = (steps: readonly Pick<MachineStep, 'tool'>[]): boolean =>
  steps.some(({ tool }) => tool !== 'workspace_read' && tool !== 'workspace_job');

const STOPPED: readonly MessageRecord['status'][] = ['aborted', 'interrupted', 'error'];
const projectOf = (run: RunRecord | undefined): string | undefined =>
  (run?.configSnapshot?.access as Partial<RunAccessSnapshot> | undefined)?.machine?.project?.id;

/** The newest answer, when it is another try after one that was stopped. What that one changed in the project is still there. */
export function findStopped(runs: readonly RunRecord[], messages: readonly MessageRecord[]): { messageId: string; stopped: string } | null {
  const newest = messages.findLast(({ role, agentId }) => role === 'assistant' && agentId !== null);
  const at = runs.findIndex(({ id }) => id === newest?.runId);
  const run = runs[at];
  const project = projectOf(run);
  if (!newest || !run || !project) return null;
  // Retry: another answer in the same place of the same run.
  const same = messages.findLast((message) =>
    message !== newest && message.runId === run.id && message.agentId === newest.agentId && message.stepRoleLabel === newest.stepRoleLabel);
  if (same) return STOPPED.includes(same.status) ? { messageId: newest.id, stopped: same.id } : null;
  // Try again: the same question in a run of its own.
  const before = runs[at - 1];
  const questionOf = (of: RunRecord | undefined) => messages.find(({ id }) => id === of?.triggerMsgId)?.content;
  if (!before || !endedEarly(before.status) || projectOf(before) !== project || questionOf(before) !== questionOf(run)) return null;
  const stopped = messages.findLast(({ runId, role }) => runId === before.id && role === 'assistant');
  return stopped ? { messageId: newest.id, stopped: stopped.id } : null;
}
