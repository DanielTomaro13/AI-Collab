import fs from 'node:fs';
import path from 'node:path';
import { projectPathProblem } from '../access.js';
import type { AppConfig } from '../config.js';
import { scanForSecrets } from '../hooks/secret-guard.js';
import { canonicalizePath } from '../sandbox/seatbelt.js';
import type { ConnectionTarget } from './types.js';

export type ProgramTarget = Extract<ConnectionTarget, { package: string }>;
export type ProgramConfig = Pick<AppConfig, 'dataDir' | 'sandboxDir'>;

/** Next to the sandbox folder and never inside it, because agents' programs may write there. One folder per connection. */
export function programsDirFor(sandboxDir: string): string {
  const sandbox = path.resolve(sandboxDir);
  return path.join(path.dirname(sandbox), `programs-${path.basename(sandbox)}`);
}

/** `code` was installed and is only read from then on. `state` belongs to the program. */
export function programDirs(config: ProgramConfig, id: string): { all: string; code: string; state: string } {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('This is not the id of a connection.');
  const all = path.join(programsDirFor(config.sandboxDir), id);
  return { all, code: path.join(all, 'code'), state: path.join(all, 'state') };
}

export const PACKAGE_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** What the app sets itself, and what would change how Node starts. */
const TAKEN_VARIABLE = /^(?:PATH|HOME|TMPDIR|LANG|NODE_OPTIONS|NODE_PATH|(?:DYLD|LD|NPM)_.*)$/i;

const KEY_WORD = /(?:key|token|secret|password|passwd|pwd|credentials?)$/i;

/** Keys hold a long piece of letters and digits without a break. Names of files and folders do not. */
const holdsRandomText = (text: string): boolean =>
  text.split(/[^A-Za-z0-9]+/).some((part) => part.length >= 20 && /\d/.test(part) && /[A-Za-z]/.test(part));

function addressHoldsKey(text: string): boolean {
  if (!text.includes('://') || !URL.canParse(text)) return false;
  const { password, searchParams } = new URL(text);
  return password !== '' || [...searchParams.keys()].some((name) => KEY_WORD.test(name));
}

/** The first word behind the name of the program that looks like a key. Such words end up in the database and in lists of what runs. */
export function keyAmong(args: readonly string[]): string | null {
  for (const [i, arg] of args.entries()) {
    const [, name = '', value = ''] = /^-{0,2}([A-Za-z0-9_.-]+)=(.*)$/s.exec(arg) ?? [];
    const option = /^--?[A-Za-z]/.test(arg) ? arg.split('=')[0]! : '';
    const next = args[i + 1];
    const named = value !== '' ? KEY_WORD.test(name) : KEY_WORD.test(option) && next !== undefined && !next.startsWith('-');
    if (named || holdsRandomText(arg) || addressHoldsKey(value || arg) || scanForSecrets(arg).hasSecrets) {
      return option || name || `${arg.slice(0, 4)}…`;
    }
  }
  return null;
}

/** Why a program with these choices cannot be installed or started, in words for the page on the Mac, or null. */
export function programProblem(target: ProgramTarget, config: ProgramConfig): string | null {
  if (!PACKAGE_NAME.test(target.package) || target.package.length > 214) return 'This is not the name of a package.';
  if (!EXACT_VERSION.test(target.version)) return 'Give one exact version, such as 1.4.2.';
  if (!isPlainEntry(target.entry)) return 'This package has nothing that can be started.';
  if (target.args.length > 50 || target.args.some((arg) => arg.length > 1_000 || /[\0\r\n]/.test(arg))) {
    return 'What stands behind the name of the program is too long.';
  }
  const key = keyAmong(target.args);
  if (key) return `“${key}” looks like a key. Put it into a variable, so that it stays in a file of its own.`;
  const variable = target.variables.find((name) => !VARIABLE_NAME.test(name) || TAKEN_VARIABLE.test(name));
  if (variable !== undefined) return `A variable cannot be called “${variable.slice(0, 40)}”.`;
  return target.folder === undefined ? null : folderProblem(target.folder, config);
}

/** Looked at again before each start, because a folder can be replaced by a link in between. */
function folderProblem(folder: string, config: ProgramConfig): string | null {
  const programs = canonicalizePath(programsDirFor(config.sandboxDir));
  const overlaps = [path.relative(programs, folder), path.relative(folder, programs)].some((way) => !/^\.\.(?:[\\/]|$)/.test(way));
  return overlaps ? "The folder holds AI-Collab's own data." : projectPathProblem(folder, config);
}

const isPlainEntry = (entry: string): boolean => /^node_modules\/\.bin\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(entry);

/** Where `npm` puts the start of a program: a link with the name that the package chose. */
export const entryFor = (command: string): string => `node_modules/.bin/${command}`;

/** The file behind the entry, or null when it is missing or lies outside the installed code. */
export function installedEntry(codeDir: string, entry: string): string | null {
  try {
    const way = path.relative(fs.realpathSync.native(codeDir), fs.realpathSync.native(path.join(codeDir, entry)));
    return way === '..' || way.startsWith(`..${path.sep}`) || path.isAbsolute(way) ? null : path.join(codeDir, entry);
  } catch {
    return null;
  }
}

/** Removes a folder in which a program wrote. It may have closed folders in it for everybody. */
export function removeFolder(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    openForRemoval(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function openForRemoval(dir: string): void {
  if (!fs.lstatSync(dir).isDirectory()) return;
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) openForRemoval(path.join(dir, entry.name));
  }
}
