import type { CopyProblem } from '../../changes/types.js';
import type { FileReason, NotCopied } from '../../../shared/changes.js';
import { AppError, ERROR_CODES } from '../../../shared/errors.js';
import { projectMissingWords, type ProjectMissing } from '../../../shared/machines.js';
import { MachineEnded } from '../ended.js';

/** What the owner reads about a project in a workspace, and why an answer ends without it. */

export const missing = (name: string, why: ProjectMissing): MachineEnded => new MachineEnded('project', projectMissingWords(name, why));

const WHY_MISSING: Partial<Record<CopyProblem, ProjectMissing>> = {
  too_many_files: 'too_many_files', too_much_data: 'too_much_data', folder_missing: 'gone',
};
export const missingFor = (name: string, problem: CopyProblem): MachineEnded => missing(name, WHY_MISSING[problem] ?? 'failed');

export const noProject = (): AppError =>
  new AppError({ code: ERROR_CODES.NOT_FOUND, message: 'There is no project in the workspace.', status: 404 });
export const cannotGoIn = (message: string): AppError => new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 400 });
export const notOnMac = (name: string): AppError =>
  new AppError({ code: ERROR_CODES.NOT_FOUND, message: `“${name}” was not found on your Mac. It may have been moved, or its disk is not connected.`, status: 409, retryable: true });
export const notLookedAt = (name: string): AppError =>
  new AppError({ code: ERROR_CODES.INTERNAL_ERROR, message: `What changed in “${name}” could not be looked at. Try again.`, status: 409, retryable: true });

const number = (n: number): string => n.toLocaleString('en-US');
export const countFiles = (n: number): string => `${number(n)} file${n === 1 ? '' : 's'}`;

/** In one line, so that the line about the answer stays one that can be read. */
const NAMES_SHOWN = 10;
const FOLDERS_SHOWN = 4;

function listed(paths: readonly string[], most: number): string {
  const more = paths.length - most;
  return `${paths.slice(0, most).map((path) => `\`${path}\``).join(', ')}${more > 0 ? ` and ${number(more)} more` : ''}`;
}

const KINDS: [whys: FileReason[], words: (n: number) => string][] = [
  [['secret_name', 'secret_text'], (n) => `${number(n)} that may hold passwords or keys`],
  [['link'], (n) => `${number(n)} link${n === 1 ? '' : 's'}`],
  [['agent_settings'], (n) => `${number(n)} that set${n === 1 ? 's' : ''} up AI programs`],
  [['not_text'], (n) => `${number(n)} that ${n === 1 ? 'is' : 'are'} not text`],
  [['too_big'], (n) => `${number(n)} that ${n === 1 ? 'is' : 'are'} too big`],
];

function leftOutWords({ files, counts }: NotCopied): string {
  const [passwords, ...kinds] = KINDS.map(([whys, words]) => {
    const n = whys.reduce((sum, why) => sum + (counts[why] ?? 0), 0);
    return n > 0 ? words(n) : null;
  });
  const folders = files.filter(({ why }) => why === 'tool_folder').map(({ path }) => path);
  // Not all of them stand in the list.
  const more = (counts.tool_folder ?? 0) - Math.min(folders.length, FOLDERS_SHOWN);
  const known = new Set<string>([...KINDS.flatMap(([whys]) => whys), 'tool_folder']);
  const others = Object.entries(counts).reduce((sum, [why, n]) => (known.has(why) ? sum : sum + n), 0);
  return [
    passwords,
    ...folders.slice(0, FOLDERS_SHOWN).map((path) => `\`${path}\``),
    more > 0 ? `${number(more)} ${folders.length > 0 ? 'more ' : ''}folder${more === 1 ? '' : 's'} that tools fill` : null,
    ...kinds,
    others > 0 ? `${number(others)} other${others === 1 ? '' : 's'}` : null,
  ].filter(Boolean).join(', ');
}

export function wentInWords(name: string, files: number, leftOut: NotCopied): string {
  const out = leftOutWords(leftOut);
  return `In: ${countFiles(files)} of “${name}”.${out && ` Left out: ${out}.`}`;
}

export function broughtInWords(fresh: readonly string[], gone: readonly string[]): string {
  return [
    fresh.length > 0 ? `Brought in from your Mac: ${listed(fresh, NAMES_SHOWN)}.` : '',
    gone.length > 0 ? `Deleted: ${listed(gone, NAMES_SHOWN)}.` : '',
  ].filter(Boolean).join(' ');
}

export const olderCopyWords = (n: number): string => `The answer works with the older copy. ${countFiles(n)} changed on your Mac since then.`;
export const offListWords = (name: string): string =>
  `“${name}” is not on the list on your Mac any more, so its copy was taken out of the workspace.`;
export const mostGoneWords = (name: string): string => `Most of “${name}” is not on your Mac just now, so nothing was brought in.`;
export const notBroughtWords = 'What has changed on your Mac could not be brought in. The answer works with the older copy.';

export const puttingIn = (name: string): string => `Putting in a copy of “${name}”`;
export const bringingIn = (n: number): string => `Bringing in ${countFiles(n)}`;
