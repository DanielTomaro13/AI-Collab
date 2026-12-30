import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_LIMITS } from '../../shared/connections.js';
import { expandHomeDir } from '../config.js';
import { splitAddress } from './address.js';
import { isObject } from './json-rpc.js';
import { EXACT_VERSION, keyAmong, PACKAGE_NAME, TAKEN_VARIABLE } from './program-files.js';
import { oneLine } from './tools.js';
import type { JsonObject } from './types.js';

/*
 * What the owner already uses in other apps on this Mac. Their files are only read, and only when the owner asks for
 * it. Keys and sign-ins that stand in them are not taken: the owner signs in once more.
 */

export interface FoundProgram {
  package: string;
  /** Exact, or a word such as "latest". */
  version: string;
  args: string[];
  folder?: string;
  /** The program is told about the folder, as the last word. */
  tellFolder: boolean;
  /** Names of what it is given, such as a key. Never the values. */
  variables: string[];
  /** Something about it was not taken, in a sentence. */
  remark?: string;
}

export type FoundWhat =
  | { kind: 'web'; url: string; /** The address holds a key, so only its beginning is here. */ holdsKey: boolean }
  | ({ kind: 'program' } & FoundProgram)
  | { kind: 'no'; why: string };

export interface Found {
  /** The same as long as the entry is the same. */
  id: string;
  name: string;
  what: FoundWhat;
}

export interface FoundApp {
  app: string;
  found: Found[];
  /** The file of the app is there but cannot be read. */
  problem?: string;
}

const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
const no = (why: string): FoundWhat => ({ kind: 'no', why });

/** Takes what stands in front of the package away: `npx -y`, `npm exec --`, `--package x`. */
function afterStarter(command: string, args: string[]): string[] | null {
  const starter = path.basename(command).replace(/\.cmd$/, '');
  const rest = [...args];
  if (starter === 'npm' || starter === 'pnpm' || starter === 'yarn') {
    const isRun = starter === 'npm' ? ['exec', 'x'] : ['dlx'];
    if (!isRun.includes(rest.shift() ?? '')) return null;
  } else if (starter !== 'npx' && starter !== 'bunx') return null;
  while (rest[0]?.startsWith('-')) {
    const flag = rest.shift()!;
    if (flag === '--') break;
    // The package stands behind it, and the name of its program comes next.
    if (flag === '-p' || flag === '--package') return [rest[0] ?? '', ...rest.slice(2)];
    if (flag.startsWith('--package=')) return [flag.slice('--package='.length), ...rest.slice(1)];
  }
  return rest;
}

function whyNot(command: string): string {
  const name = path.basename(command);
  if (/^(?:docker|podman)$/.test(name)) return 'It runs in Docker. AI-Collab starts only programs from npm.';
  if (/^(?:uvx?|pipx?|python[\d.]*)$/.test(name)) return 'It is written in Python. AI-Collab starts only programs from npm.';
  if (/^(?:node|bun|deno|tsx)$/.test(name) || command.includes('/') || command.startsWith('.')) return 'It starts a file of its own. AI-Collab starts only programs from npm.';
  return `It starts “${name.slice(0, 40)}”. AI-Collab starts only programs from npm.`;
}

const isFolder = (word: string): boolean =>
  /^(?:\/|~\/)/.test(word) && (fs.statSync(expandHomeDir(word), { throwIfNoEntry: false })?.isDirectory() ?? false);

/** What a line such as `npx -y @example/files@1.4 ~/Documents` starts. */
export function readCommand(command: string, args: string[], variables: string[] = []): FoundWhat {
  const [wanted = '', ...rest] = afterStarter(command, args) ?? [];
  if (!wanted) return no(command.includes('${') ? 'It is a program that only the other app can start.' : whyNot(command));
  // `@example/files@1.4.2`: the first sign belongs to the name.
  const at = wanted.indexOf('@', 1);
  const [name, version] = at === -1 ? [wanted, 'latest'] : [wanted.slice(0, at), wanted.slice(at + 1)];
  if (!PACKAGE_NAME.test(name)) return no('It does not come from npm, so AI-Collab cannot check where it is from.');
  const address = rest.find((word) => /^https?:\/\//.test(word));
  // It only passes everything on to an address, and the app can go there itself.
  if (name === 'mcp-remote' && address) return webFrom(address);
  // The way to a folder on this Mac can look like random text, as the folders for temporary files do.
  const holdsKey = keyAmong(rest.map((word) => (isFolder(word) ? '' : word))) !== null;
  // `${NAME}` is filled in by the other app.
  const isFilledIn = rest.some((word) => word.includes('${'));
  const words = holdsKey || isFilledIn ? [] : rest.map((word) => (isFolder(word) ? expandHomeDir(word) : word));
  const folders = words.filter(isFolder);
  const isLast = folders.length > 0 && words.at(-1) === folders[0];
  const remarks = [
    ...(holdsKey ? ['What stood behind its name holds a key, so it was not taken. Enter it again.'] : []),
    ...(isFilledIn ? ['What stood behind its name is put together by the other app, so it was not taken.'] : []),
    ...(folders.length > 1 ? ['It used several folders. Here it can read one.'] : []),
  ];
  return {
    kind: 'program',
    package: name,
    version: EXACT_VERSION.test(version) || /^[a-z]+$/i.test(version) ? version : 'latest',
    args: isLast ? words.slice(0, -1) : words.filter((word) => !folders.slice(1).includes(word)),
    ...(folders[0] ? { folder: folders[0] } : {}),
    tellFolder: folders.length === 0 || isLast,
    variables,
    ...(remarks.length > 0 ? { remark: remarks.join(' ') } : {}),
  };
}

function webFrom(address: string): FoundWhat {
  if (!URL.canParse(address) || !/^https?:$/.test(new URL(address).protocol)) return no('Its address cannot be read.');
  const { target, keys } = splitAddress(address);
  return { kind: 'web', url: target.url, holdsKey: keys.url !== undefined };
}

/** One entry of a list of services, as Claude, Cursor and many plugins write it. */
export function readEntry(entry: unknown): FoundWhat {
  if (!isObject(entry)) return no('It cannot be read.');
  const address = [entry.url, entry.serverUrl, entry.httpUrl].find((value) => typeof value === 'string' && value !== '');
  if (typeof address === 'string') return address.includes('${') ? no('Its address is put together by the other app.') : webFrom(address);
  if (typeof entry.command !== 'string' || !entry.command) return no('It says neither an address nor a program.');
  const names = isObject(entry.env) ? Object.keys(entry.env).filter((name) => !TAKEN_VARIABLE.test(name)) : [];
  // Some write the whole line into one field.
  const [command = '', ...first] = entry.args === undefined ? splitWords(entry.command) : [entry.command];
  return readCommand(command, [...first, ...textsOf(entry.args)], names);
}

/** The words of a line for the Terminal. */
export const splitWords = (line: string): string[] =>
  [...line.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s"'\\]|\\.))+/g)].map(([whole]) =>
    whole.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/g, (_part, double?: string, single?: string, plain?: string) => double?.replace(/\\(.)/g, '$1') ?? single ?? plain ?? ''),
  );

export function readEntries(entries: unknown): Found[] {
  if (!isObject(entries)) return [];
  return Object.entries(entries).map(([name, entry]) => ({ id: idOf(name, entry), name: oneLine(name, TOOL_LIMITS.nameChars) || 'Without a name', what: readEntry(entry) }));
}

const idOf = (name: string, entry: unknown): string => createHash('sha256').update(JSON.stringify([name, entry])).digest('hex').slice(0, 24);

// --- The apps ---

/** The tables about services in the settings of Codex, which are written in TOML. Everything else in the file is passed over. */
export function readCodexTables(text: string): JsonObject {
  const tables = Object.create(null) as Record<string, JsonObject>;
  let into: JsonObject | null = null;
  for (const line of joinLists(text)) {
    const header = /^\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*(?:\.\s*(\w+)\s*)?\]/.exec(line);
    if (header) {
      const table = (tables[(header[1] ?? header[2] ?? header[3])!] ??= {});
      into = header[4] ? ((table[header[4]] = {}) as JsonObject) : table;
    } else if (line.startsWith('[')) into = null;
    const [, name, value] = /^["']?([\w-]+)["']?\s*=\s*(.+)$/.exec(line) ?? [];
    if (into && !header && name && value) into[name] = readToml(value);
  }
  return tables;
}

/** Lines without remarks. A list over several lines becomes one. */
function joinLists(text: string): string[] {
  const lines: string[] = [];
  let open = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^((?:[^"'#]|"(?:[^"\\]|\\.)*"|'[^']*')*)#.*$/, '$1').trim();
    if (!line) continue;
    open = open ? `${open} ${line}` : line;
    const bare = open.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '');
    if (/=\s*\[/.test(bare) && !bare.endsWith(']')) continue;
    lines.push(open);
    open = '';
  }
  return lines;
}

function readToml(value: string): unknown {
  const words = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map(([, double, single]) => double?.replace(/\\(.)/g, '$1') ?? single ?? '');
  if (value.startsWith('[')) return words;
  if (value.startsWith('{')) {
    return Object.fromEntries([...value.matchAll(/["']?([\w-]+)["']?\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^,}]+)/g)].map(([, name]) => [name, '']));
  }
  return words[0] ?? value;
}

const inProjects = (settings: JsonObject): JsonObject[] =>
  isObject(settings.projects) ? Object.values(settings.projects).filter(isObject).map(({ mcpServers }) => (isObject(mcpServers) ? mcpServers : {})) : [];

const APPS: { app: string; file: string; read(text: string): Found[] }[] = [
  { app: 'Claude', file: 'Library/Application Support/Claude/claude_desktop_config.json', read: (text) => readEntries((JSON.parse(text) as JsonObject).mcpServers) },
  {
    app: 'Claude Code',
    file: '.claude.json',
    read(text) {
      const settings = JSON.parse(text) as JsonObject;
      return [settings.mcpServers, ...inProjects(settings)].flatMap(readEntries);
    },
  },
  { app: 'Codex', file: '.codex/config.toml', read: (text) => readEntries(readCodexTables(text)) },
  { app: 'Cursor', file: '.cursor/mcp.json', read: (text) => readEntries((JSON.parse(text) as JsonObject).mcpServers) },
];
export const APP_NAMES = APPS.map(({ app }) => app);

/** Each app that has something, with every entry once. */
export function foundOn(home: string): FoundApp[] {
  return APPS.flatMap(({ app, file, read }): FoundApp[] => {
    const place = path.join(home, file);
    let text: string;
    try {
      text = fs.readFileSync(place, 'utf8');
    } catch (error) {
      const isMissing = ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
      return isMissing ? [] : [{ app, found: [], problem: `The settings of ${app} cannot be read.` }];
    }
    try {
      const found = read(text);
      const isFirst = ({ name, what }: Found, i: number): boolean => found.findIndex((one) => one.name === name && JSON.stringify(one.what) === JSON.stringify(what)) === i;
      return found.length > 0 ? [{ app, found: found.filter(isFirst) }] : [];
    } catch {
      return [{ app, found: [], problem: `The settings of ${app} cannot be read.` }];
    }
  });
}
