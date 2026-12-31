import path from 'node:path';
import { CHANGE_LIMITS, isLockFile, type FileProblem, type FileReason } from '../../shared/changes.js';
import { scanForSecrets } from '../hooks/secret-guard.js';
import { isSecretPath } from '../sandbox/secret-files.js';
import { hasHidden, newLines } from './lines.js';
import { hasNewServer } from './servers.js';
import type { MarksOf, PathProblem, SameName, TextProblem } from './types.js';

/** Folders that tools fill by themselves. */
export const TOOL_FOLDERS: ReadonlySet<string> = new Set([
  '.git', '.hg', '.svn', '.jj', 'node_modules', 'bower_components', '.yarn', '.pnpm-store', 'dist', 'build', 'out',
  'coverage', '.nyc_output', 'target', 'vendor', 'venv', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.tox', 'pods', 'deriveddata', '.build', '.next', '.nuxt', '.output', '.svelte-kit', '.astro',
  '.angular', '.parcel-cache', '.turbo', '.nx', '.vercel', '.netlify', '.wrangler', '.expo', '.dart_tool', '.cache',
  '.gradle', '.terraform', '.serverless',
]);

/** In these editors keep the login of a server. */
const SERVER_LOGINS = /(?:^|\/)(?:\.ftpconfig|\.ftppass|sftp\.json|sftp-config\.json|\.remote-sync\.json)$/i;

/** Closed to every copy of a project: what no agent may read in a folder, and what needs more care because a copy goes further. */
export const isClosedToCopies = (name: string): boolean => isSecretPath(name) || SERVER_LOGINS.test(name);

/** Folders and files with which programs of agents are set up. */
const AGENT_SETTINGS = new Set([
  '.claude', '.claude.json', '.claudeignore', '.codex', '.agents', '.agent', '.grok', '.gemini', '.geminiignore',
  '.antigravity', '.cursor', '.cursorrules', '.cursorignore', '.windsurf', '.windsurfrules', '.clinerules', '.roo',
  '.continue', '.kiro', '.mcp.json',
]);

/** The only names with a dot at the start that agents may change or add. */
const OPEN_DOT_FILES = new Set([
  '.gitignore', '.gitattributes', '.editorconfig', '.prettierrc', '.prettierignore', '.eslintignore', '.dockerignore',
  '.nvmrc', '.node-version', '.env.example',
]);

/** Files with which other programs start something. The list can never be complete. */
const STARTS_PROGRAMS =
  /^(?:package\.json|(?:gnu)?makefile|.*\.mk|rakefile|gemfile|podfile|procfile|justfile|(?:.*\.)?dockerfile(?:\..*)?|(?:docker-)?compose(?:\..*)?\.ya?ml|build\.gradle.*|settings\.gradle.*|.*\.config\..+|\.eslintrc.*|gulpfile\..*|gruntfile\..*|setup\.py|conftest\.py|pyproject\.toml|build\.rs|package\.swift|cmakelists\.txt|.*\.(?:sh|bash|zsh|command|bat|cmd|ps1|code-workspace)|project\.pbxproj)$/;

const STEERS_AGENTS = /^(?:agents|claude|gemini|grok)(?:\.[a-z]+)?\.md$/;

/** Characters that cannot be shown or that stand for something else in a path. */
const BAD_NAME = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD\\]|%2e/iu;

const isAscii = (text: string): boolean => !/[^\x00-\x7F]/.test(text);

/** `sameName` for one part of a path. */
export const samePart = (part: string): string =>
  isAscii(part) ? part.toLowerCase() : part.normalize('NFKC').toLowerCase().normalize('NFKC');

export const sameName: SameName = (name) => name.split('/').map(samePart).join('/');

/** The path without the quotes and the `./` that a model may put around it. */
export const plainPath = (written: string): string =>
  written.trim().replace(/^(["'`])(.*)\1$/, '$2').replace(/^(?:\.\/)+/, '');

/** What says where in the file something is: `:12`, `:12:5`, `#L12-L15`, ` (line 12)`, `, lines 12-15`. */
const PLACE_IN_FILE = /(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?|[\s,]*\(?\blines? \d+(?:\s*[-–]\s*\d+)?\)?)$/i;

/**
 * The file that a model means with a path it wrote down, or null when that is not certain. It can be
 * one of the `changed` files or, through `inCopy`, any other file of the project. A path that is
 * exactly right always counts as it is written.
 */
export function fileMeant(
  written: string,
  o: { changed: readonly string[]; inCopy: (name: string) => string | null; folders: readonly string[] },
): string | null {
  const plain = plainPath(written);
  const file = plainPath(plain.replace(PLACE_IN_FILE, ''));
  const inside = file.replace(/^\/+/, '');
  const folder = o.folders.map((name) => `${name.replace(/^\/+/, '')}/`).find((name) => inside.startsWith(name));
  const short = folder ? inside.slice(folder.length) : inside;
  for (const name of [plain, file, inside, short]) {
    const exact = o.changed.find((path) => path.normalize('NFC') === name.normalize('NFC')) ?? o.inCopy(name);
    if (exact !== null) return exact;
  }
  const wanted = sameName(short);
  const alike = o.changed.filter((path) => sameName(path) === wanted);
  const byName = wanted.includes('/') ? [] : o.changed.filter((path) => sameName(path).split('/').at(-1) === wanted);
  return [alike, byName].find((found) => found.length === 1)?.[0] ?? null;
}

const lastPart = (file: string): string => file.slice(file.lastIndexOf('/') + 1);

/** Whether `name` stands in a sentence on its own, and not as a part of another name. */
function hasName(sentence: string, name: string): boolean {
  if (!sentence.includes(name)) return false;
  const exact = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${exact}(?![\\p{L}\\p{N}_-])`, 'u').test(sentence);
}

/** Whether a sentence could be about a file. A name like `Dockerfile` or `server` can also be an ordinary word. */
export const mayName = (sentence: string, file: string): boolean => hasName(sameName(sentence), lastPart(sameName(file)));

/**
 * The files that a sentence names, by their name alone or with the folders in front. One without a
 * dot in its name could be an ordinary word, so it counts only with its folders.
 */
export function filesNamed(sentence: string, files: readonly string[]): string[] {
  const words = sameName(sentence);
  return files.filter((file) => {
    const whole = sameName(file);
    const last = lastPart(whole);
    const name = last.includes('.') ? last : whole;
    return /[./]/.test(name) && hasName(words, name);
  });
}

export function isToolFolder(name: string): boolean {
  return TOOL_FOLDERS.has(samePart(name));
}

/** Why no text of this path is read, whatever is in the file. `kind` is what the last part names. */
export function nameProblem(relative: string, kind: 'file' | 'folder' = 'file'): FileReason | null {
  const parts = relative.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part === '~')) return 'outside';
  if (BAD_NAME.test(relative)) return 'bad_name';
  const last = parts.length - 1;
  // An example holds no real values. Agents may add one, but `copyFolder` never copies one.
  const secret = parts[last] === '.env.example' ? parts.slice(0, last).join('/') : relative;
  if (isClosedToCopies(secret) || isClosedToCopies(sameName(secret))) return 'secret_name';
  // `.git` is a file in a worktree. A file called `build` or `target` is one of the owner's own.
  if (parts.some((part, i) => isToolFolder(part) && (i < last || kind === 'folder' || samePart(part) === '.git'))) {
    return 'tool_folder';
  }
  return parts.some((part) => AGENT_SETTINGS.has(samePart(part))) ? 'agent_settings' : null;
}

/**
 * Whether `wanted` clashes with something that is there: the same name written differently, a file
 * where a folder is needed, or the other way round.
 */
function clash(wanted: string, there: string): 'same' | 'inside' | 'above' | 'same_name' | null {
  let i = 0;
  const shorter = Math.min(wanted.length, there.length);
  while (i < shorter && wanted.charCodeAt(i) === there.charCodeAt(i)) i += 1;
  if (i === wanted.length && i === there.length) return 'same';
  if (i === there.length && wanted[i] === '/') return 'inside';
  if (i === wanted.length && there[i] === '/') return 'above';
  // Two plain characters are the same only in another letter case, which is one bit. This settles
  // nearly all names of a large folder.
  const [x, y] = [wanted.charCodeAt(i) || 0, there.charCodeAt(i) || 0];
  if (x < 128 && y < 128 && (x | 32) !== (y | 32)) return null;
  const from = wanted.lastIndexOf('/', i - 1) + 1;
  const partOf = (name: string): string => {
    const end = name.indexOf('/', from);
    return end < 0 ? name.slice(from) : name.slice(from, end);
  };
  const [a, b] = [partOf(wanted), partOf(there)];
  // Folders with the same name in both paths, or names that only begin in the same way.
  if (a === b) return null;
  return samePart(a) === samePart(b) ? 'same_name' : null;
}

/** Why agents may not change a file with this name, whatever lies beside it. `isThere`: the project has it already. */
export function ownProblem(relative: string, isThere: boolean): FileReason | null {
  const byName = nameProblem(relative);
  if (byName) return byName;
  const parts = relative.split('/');
  const last = parts.length - 1;
  if (parts.some((part, i) => part.startsWith('.') && !(i === last && OPEN_DOT_FILES.has(part)))) return 'protected';
  if (isThere) return null;
  // Longer names cannot be written, or cannot be sent back when the owner looks at the file.
  if (relative.length > 1024 || parts.some((part) => Buffer.byteLength(part) > 255)) return 'bad_name';
  return hasHidden(relative) || parts.some((part) => part !== part.trim()) ? 'bad_name' : null;
}

export const pathProblem: PathProblem = (relative, copy) => {
  const isThere = copy.files.has(relative);
  const own = ownProblem(relative, isThere);
  if (own || isThere) return own;
  for (const { path: there, why } of copy.notCopied) {
    const how = clash(relative, there);
    if (how === 'same' || how === 'inside') return why;
    if (how) return how === 'above' ? 'not_a_file' : 'same_name';
  }
  for (const there of copy.files.keys()) {
    const how = clash(relative, there);
    if (how) return how === 'same_name' ? 'same_name' : 'not_a_file';
  }
  return null;
};

export const textProblem: TextProblem = (text, copiesDir) => {
  if (Buffer.byteLength(text) > CHANGE_LIMITS.fileBytes) return 'too_big';
  if (text.includes('\0') || /\p{Cs}/u.test(text)) return 'not_text';
  // The last two names also find a path that is written with `~` or `$HOME`.
  const place = `${path.basename(path.dirname(copiesDir))}/${path.basename(copiesDir)}`;
  if (text.includes(copiesDir) || text.includes(place)) return 'names_copy';
  return scanForSecrets(text).hasSecrets ? 'secret_text' : null;
};

export const marksOf: MarksOf = ({ path: relative, before, after, mode }) => {
  if (after === null) return [];
  const name = samePart(relative.slice(relative.lastIndexOf('/') + 1));
  const starts = STARTS_PROGRAMS.test(name) || ((mode ?? 0) & 0o111) !== 0 || after.startsWith('#!');
  return [
    ...(starts ? (['starts_programs'] as const) : []),
    ...(STEERS_AGENTS.test(name) ? (['steers_agents'] as const) : []),
    // What the owner had there already is shown as well, but it needs no second look.
    ...(newLines(before, after).some(hasHidden) ? (['hidden_characters'] as const) : []),
    ...(isLockFile(name) && hasNewServer(name, before, after) ? (['new_address'] as const) : []),
  ];
};

/** Counts a list of problems by reason. */
export function countReasons(problems: readonly FileProblem[]): Partial<Record<FileReason, number>> {
  const counts: Partial<Record<FileReason, number>> = {};
  for (const { why } of problems) counts[why] = (counts[why] ?? 0) + 1;
  return counts;
}
