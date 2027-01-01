import { createHash } from 'node:crypto';
import { CHANGE_LIMITS, type FileReason, type NotCopied } from '../../shared/changes.js';
import { isToolFolder, sameName } from '../changes/rules.js';
import { RESULTS } from './made.js';
import { shortened } from './one-line.js';
import type { MachineFolders } from './places/types.js';
import type { NamedFiles, ToldProject } from './project/types.js';

/**
 * What an AI reads about the project in its workspace. The words of the app stand in the paragraph. How things stand comes as
 * data into the block with the state of the workspace, and there a file has a name only when it was in the copy from the start:
 * the workspace has the internet, and what stayed out or is new on the Mac is nothing to tell there.
 */

/** Where the folder is in the workspace. */
type Work = Pick<MachineFolders, 'work'>;

const WHAT_IT_IS =
  'with a Git history that begins with how it was on their Mac. Work on it there: read it, change it, run its tests. Their own files do not change by that.';
const COMES_BACK =
  'When your answer ends, the app compares this folder with what it put in and shows the person each changed text file, and they decide about every one. ' +
  'So change only what belongs to the task, leave no notes or trial files in it, and do not move or rename the folder. ' +
  `Changed files of the project do not go into ${RESULTS}. The app looks at the files and not at Git, so you need not commit.`;
const STAYS_THERE =
  'These do not get to the person that way: files and folders whose name begins with a dot, except a few such as .gitignore; ' +
  'folders that tools fill, such as node_modules and dist; pictures and everything else that is not text; ' +
  `files over ${CHANGE_LIMITS.fileBytes / 1_000_000} MB; texts with a password or key; and the mark that a file may be started. ` +
  `If the task needs one of them, say so. A picture or a document for the person goes into ${RESULTS}.`;
const NOTHING_COMES_BACK = `The person does not get what you change in this folder. Put into ${RESULTS} what they should have, and say so.`;
const LEFT_OUT = 'Files with passwords, settings of AI programs, links and some large files were left out of the copy.';
const MEDIA_LEFT_OUT = 'Pictures, fonts and sounds were left out as well.';
const IF_MISSING = 'If something fails because of that, say which file it needs, and do not make up its content.';

/** Of its own, because a workspace without a project is described as before there were any. */
export const PROJECT_PROMPT_HASH = createHash('sha256')
  .update(JSON.stringify([WHAT_IT_IS, COMES_BACK, STAYS_THERE, NOTHING_COMES_BACK, LEFT_OUT, MEDIA_LEFT_OUT, IF_MISSING])).digest('hex');

/** The app chooses the name of the folder. It is the only thing about the project that stands among the words of the app. */
const OWN_NAME = /^(?!\.{1,2}$)[\p{L}\p{M}\p{N}._-]{1,40}$/u;

export function projectParagraph({ inside, suggests, hasMedia }: Pick<ToldProject, 'inside' | 'suggests' | 'hasMedia'>, { work }: Work): string {
  if (!OWN_NAME.test(inside)) throw new Error('The folder of the project has a name that the app did not choose.');
  const isHere = `A copy of the person's project is in ${work}/${inside}, ${WHAT_IT_IS}`;
  return [
    `${isHere} ${suggests ? COMES_BACK : NOTHING_COMES_BACK}`,
    ...(suggests ? [STAYS_THERE] : []),
    [LEFT_OUT, ...(hasMedia ? [] : [MEDIA_LEFT_OUT]), IF_MISSING].join(' '),
  ].join('\n\n');
}

// How things stand

/** The most of one line of names, so that one of them does not take the place of the others. */
const LINE_CHARS = 200;
/** For how many more there are. */
const COUNT_CHARS = 40;
const FOLDERS_NAMED = 4;
/** The history that is in the copy is not that of the person, so nobody has to hear that theirs is missing. */
const HISTORIES: ReadonlySet<string> = new Set(['.git', '.hg', '.svn', '.jj']);

const number = (n: number): string => n.toLocaleString('en-US');
const count = (n: number, one: string): string => `${number(n)} ${one}${n === 1 ? '' : 's'}`;
const lastPart = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** By the clock of the Mac: `31 Dec, 2:02 PM`. */
function whenWords(at: number): string {
  const part = (o: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat('en-US', o).format(at).replace(/\s/g, ' ');
  return `${part({ day: 'numeric' })} ${part({ month: 'short' })}, ${part({ hour: 'numeric', minute: '2-digit' })}`;
}

const isOrAre = (n: number): string => (n === 1 ? 'is' : 'are');
const KINDS: [whys: FileReason[], words: (n: number) => string][] = [
  [['secret_name', 'secret_text'], (n) => `${number(n)} that may hold passwords`],
  [['link'], (n) => count(n, 'link')],
  [['agent_settings'], (n) => `${number(n)} with settings of AI programs`],
  [['not_text'], (n) => `${number(n)} that ${isOrAre(n)} not text`],
  [['too_big'], (n) => `${number(n)} that ${isOrAre(n)} too large`],
];
const KNOWN: ReadonlySet<string> = new Set<FileReason>([...KINDS.flatMap(([whys]) => whys), 'tool_folder']);

/** Without the name of any file. Folders that tools fill have one, out of the list of the app. */
function leftOutWords({ files, counts }: NotCopied): string {
  const [passwords = [], ...kinds] = KINDS.map(([whys, words]) => {
    const n = whys.reduce((sum, why) => sum + (counts[why] ?? 0), 0);
    return n > 0 ? [words(n)] : [];
  });
  const others = Object.entries(counts).reduce((sum, [why, n]) => (KNOWN.has(why) ? sum : sum + n), 0);
  const listed = files.filter(({ why }) => why === 'tool_folder').map(({ path }) => sameName(lastPart(path)));
  const folders = [...new Set(listed)].filter((name) => isToolFolder(name) && !HISTORIES.has(name));
  const hasMore = folders.length > FOLDERS_NAMED || (counts.tool_folder ?? 0) > listed.length;
  return [
    ...passwords,
    ...folders.slice(0, FOLDERS_NAMED),
    ...(hasMore ? [`${folders.length > 0 ? 'other ' : ''}folders that tools fill`] : []),
    ...kinds.flat(),
    ...(others > 0 ? [count(others, 'other')] : []),
  ].join(', ');
}

/** As many names as there is room for. Half a path would be the path of something else, so what does not fit is only counted. */
function named({ inBase, others }: NamedFiles, room: number): string {
  const shown: string[] = [];
  for (const path of inBase) {
    const next = shortened(path, room + 1);
    if ([...shown, next].join(', ').length > room) break;
    shown.push(next);
  }
  const more = inBase.length - shown.length;
  const counted = [
    ...(more > 0 ? [shown.length > 0 ? `${number(more)} more` : count(more, 'file')] : []),
    ...(others > 0 ? [count(others, 'new file')] : []),
  ];
  const last = counted.pop();
  const first = [...shown, ...counted].join(', ');
  return last && first ? `${first} and ${last}` : (last ?? first);
}

/** Lines for the block with the state, together not longer than `room`. */
export function projectLines(told: ToldProject, { work }: Work, room: number): string[] {
  const { inside, putAt, files, leftOut, broughtIn, onMac, waiting, notTaken, applied } = told;
  const out = leftOutWords(leftOut);
  const first = `Project: ${work}/${inside}, put in ${whenWords(putAt)}, ${count(files, 'file')}${out && `. Left out: ${out}`}`;
  const all: [words: string, files: NamedFiles][] = [
    ['Brought in from their Mac just now', broughtIn],
    ['Changed on their Mac and not brought in', onMac],
    ['Waits for their yes', waiting],
    ['Not taken by the person, still changed here', notTaken],
    ['Applied on their Mac since the last answer', applied],
  ];
  const lists = all.filter(([, { inBase, others }]) => inBase.length + others > 0);
  const each = Math.min(LINE_CHARS, Math.floor((room - first.length) / lists.length) - 1);
  let used = -1;
  return [first, ...lists.map(([words, of]) => `${words}: ${named(of, each - words.length - 2 - COUNT_CHARS)}`)]
    .filter((line) => (used += line.length + 1) <= room);
}

// After a file was written

const CANNOT_USE_NAME = 'its name cannot be used on their Mac.';
const NEVER = 'the app never takes such files back.';
const WHY_STAYS: Partial<Record<FileReason, string>> = {
  protected: 'its name begins with a dot. Tell them what to change in it.',
  tool_folder: 'tools fill this folder by themselves.',
  secret_name: NEVER,
  secret_text: NEVER,
  agent_settings: NEVER,
};

/** Behind the result of a tool that has written to `path`. Empty when the person will see the file, or was not going to see any. */
export function staysThereNote(project: Pick<ToldProject, 'suggests' | 'staysThere'> | null | undefined, path: string): string {
  const why = project?.suggests ? project.staysThere(path) : null;
  return why ? ` [This file does not get to the person: ${WHY_STAYS[why] ?? CANNOT_USE_NAME}]` : '';
}
