import fs from 'node:fs';
import path from 'node:path';
import { resolveBinaryOnPath } from '../adapters/process-runner.js';
import type { DbClient } from '../db/client.js';
import { DISK_FULL, startInBox, untilEnded, type ProgramBox } from '../sandbox/connection.js';
import { canonicalizePath, removeLeftovers } from '../sandbox/seatbelt.js';
import {
  asOneLine, entryFor, EXACT_VERSION, inPlainWords, installedEntry, PACKAGE_NAME, programDirs, programProblem, removeFolder,
  type ProgramConfig, type ProgramTarget,
} from './program-files.js';
import { endProgram, endWithApp } from './program-run.js';
import { ServiceError, type JsonObject } from './types.js';

const REGISTRY = 'https://registry.npmjs.org/';
const LOOK_LIMIT_MS = 30_000;
const INSTALL_LIMIT_MS = 5 * 60_000;
const MAX_FACTS_BYTES = 50 * 1024 * 1024;

const refused = (message: string): ServiceError => new ServiceError('refused', message);
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
const objectAt = (from: JsonObject, name: string): JsonObject => (isObject(from[name]) ? from[name] : {});

/** What the page on the Mac shows before a program is installed. All of it comes from the registry of npm. */
export interface PackageFacts {
  name: string;
  /** Exact, also when another word such as "latest" was asked for. */
  version: string;
  isNewest: boolean;
  /** Size of the package alone, without the packages it needs. Null when the registry does not say. */
  bytes: number | null;
  /** Who uploaded this version, or who may, when a build service did it for them. */
  publisher: string;
  publishedAt: number;
  /** Goes into `ConnectionTarget.entry`. */
  entry: string;
  /** The publisher advises against this version, in their words. */
  warning?: string;
}

async function readFacts(name: string): Promise<JsonObject> {
  const away = new ServiceError('away', 'npm could not be reached. Try it again later.');
  const facts: unknown = await fetchText(`${REGISTRY}${name.replace('/', '%2f')}`)
    .then((text) => (text === null ? null : JSON.parse(text)))
    .catch(() => Promise.reject(away));
  if (!isObject(facts)) throw refused(`“${name}” is not on npm.`);
  return facts;
}

/** Null when there is nothing at this address. */
async function fetchText(address: string): Promise<string | null> {
  const response = await fetch(address, { signal: AbortSignal.timeout(LOOK_LIMIT_MS), redirect: 'error', headers: { accept: 'application/json' } });
  if (response.status === 404) return null;
  if (!response.ok || !response.body) throw new Error(`status ${response.status}`);
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_FACTS_BYTES) throw new Error('too long');
    text += decoder.decode(chunk, { stream: true });
  }
  return text;
}

/** The command that `npx` would start: the only one, or the one with the name of the package. */
function commandOf(name: string, bin: unknown): string | null {
  const ownName = name.split('/').at(-1)!;
  if (typeof bin === 'string') return ownName;
  if (!isObject(bin)) return null;
  const commands = Object.keys(bin);
  return new Set(Object.values(bin)).size === 1 ? commands[0]! : commands.includes(ownName) ? ownName : null;
}

function publisherOf(version: JsonObject): string {
  const uploader = objectAt(version, '_npmUser');
  const people = Array.isArray(version.maintainers) ? version.maintainers.filter(isObject).map((person) => person.name) : [];
  const names = isObject(uploader.trustedPublisher) || typeof uploader.name !== 'string' ? people : [uploader.name];
  const known = names.filter((who): who is string => typeof who === 'string');
  if (known.length === 0) return 'unknown';
  return asOneLine(known.length > 3 ? `${known.slice(0, 3).join(', ')} and ${known.length - 3} more` : known.join(', '));
}

/** Looks a package up. `version` is an exact one or a word such as "latest"; without it the newest counts. */
export async function resolvePackage(name: string, version = 'latest'): Promise<PackageFacts> {
  if (!PACKAGE_NAME.test(name)) throw refused('This is not the name of a package.');
  const facts = await readFacts(name);
  const tags = objectAt(facts, 'dist-tags');
  const exact = EXACT_VERSION.test(version) ? version : Object.hasOwn(tags, version) ? tags[version] : null;
  if (typeof exact !== 'string') throw refused('Give one exact version, such as 1.4.2.');
  const versions = objectAt(facts, 'versions');
  const found = Object.hasOwn(versions, exact) ? versions[exact] : null;
  if (!isObject(found) || facts.name !== name) throw refused(`“${name}” has no version ${exact}.`);
  const command = commandOf(name, found.bin);
  if (!command) throw refused(`“${name}” is not a program that can be started.`);
  const size = objectAt(found, 'dist').unpackedSize;
  const publishedAt = Date.parse(String(objectAt(facts, 'time')[exact]));
  if (Number.isNaN(publishedAt)) throw refused(`npm does not say when “${name}” ${exact} was published.`);
  return {
    name,
    version: exact,
    isNewest: tags.latest === exact,
    bytes: typeof size === 'number' ? size : null,
    publisher: publisherOf(found),
    publishedAt,
    entry: entryFor(command),
    ...(typeof found.deprecated === 'string' && found.deprecated ? { warning: asOneLine(found.deprecated).slice(0, 300) } : {}),
  };
}

/** It came inside another package and is covered by the checksum of that one. */
const isPartOfAnother = (entry: JsonObject): boolean => entry.inBundle === true && entry.resolved === undefined && entry.link === undefined;

function isFromRegistry(entry: JsonObject, registry: string): boolean {
  if (entry.link !== undefined || typeof entry.resolved !== 'string' || !URL.canParse(entry.resolved)) return false;
  const { origin, username, password } = new URL(entry.resolved);
  const isSigned = typeof entry.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity);
  return origin === new URL(registry).origin && username === '' && password === '' && isSigned;
}

/**
 * Why npm must not fetch what is in this lock file, or null. Everything has to come from the registry with a checksum.
 * Packages from elsewhere bring settings and steps of their own, which npm follows.
 */
export function lockProblem(lock: unknown, target: Pick<ProgramTarget, 'package' | 'version'>, registry = REGISTRY): string | null {
  const packages = isObject(lock) ? objectAt(lock, 'packages') : {};
  const own = packages[`node_modules/${target.package}`];
  if (!isObject(own) || own.version !== target.version) return `npm did not find “${target.package}” ${target.version}.`;
  for (const [place, entry] of Object.entries(packages)) {
    if (place === '') continue;
    const isInside = place.startsWith('node_modules/') && !place.split('/').includes('..');
    if (!isObject(entry) || !isInside || !(isFromRegistry(entry, registry) || isPartOfAnother(entry))) {
      const name = place.split('node_modules/').at(-1)!.replace(/^(?:\.\.\/)+/, '').slice(0, 100);
      return `“${target.package}” needs “${name}”, which does not come from npm. AI-Collab cannot check it, so it was not installed.`;
    }
  }
  return null;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The npm that belongs to this Node, as a file that Node can run without a shell. */
export function findNpm(): string | null {
  const besideNode = path.join(path.dirname(path.dirname(canonicalizePath(process.execPath))), 'lib/node_modules/npm/bin/npm-cli.js');
  const candidates = [process.env.npm_execpath, besideNode, resolveBinaryOnPath('npm')];
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const real = canonicalizePath(candidate);
    if (path.basename(real) === 'npm-cli.js') return real;
  }
  return null;
}

/** What npm says about a failure, in words of the app where they are known. */
function npmProblem(stderr: string, target: ProgramTarget): ServiceError {
  const code = /^npm (?:error|ERR!) code (\w+)/m.exec(stderr)?.[1] ?? '';
  if (/^(?:ENOTFOUND|EAI_AGAIN|ECONN\w+|ETIMEDOUT|ERR_SOCKET_TIMEOUT|EHOSTUNREACH|ENETUNREACH)$/.test(code)) {
    return new ServiceError('away', 'npm could not be reached. Try it again later.');
  }
  if (code === 'EBADENGINE') {
    const needed = /Required: \{"node":"([0-9.x*<>=^~| -]{1,60})"/.exec(stderr)?.[1];
    return refused(`“${target.package}” ${target.version} needs ${needed ? `Node ${needed}` : 'another version of Node'}. This Mac has Node ${process.versions.node}.`);
  }
  if (code === 'ENOSPC') return new ServiceError('away', DISK_FULL);
  if (code === 'EBADPLATFORM') return refused(`“${target.package}” ${target.version} does not run on this Mac.`);
  if (code === 'EINTEGRITY') return refused('What npm sent is not what its list says. Nothing was installed.');
  return refused(`npm could not install “${target.package}” ${target.version}${code ? ` (${code})` : ''}.`);
}

function sizeOf(dir: string): number {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const target = path.join(dir, entry.name);
    return sum + (entry.isDirectory() ? sizeOf(target) : fs.lstatSync(target).size);
  }, 0);
}

export interface InstallOptions {
  config: ProgramConfig;
  db: DbClient;
  signal?: AbortSignal;
  /** Another registry, for tests. */
  registry?: string;
}

/**
 * Puts the code of a program into its folder, in the exact version that the owner saw, and starts nothing of it. An
 * older version stays in use until the new one is complete. npm itself runs in the box of the programs as well.
 */
export async function installProgram(id: string, target: ProgramTarget, o: InstallOptions): Promise<{ bytes: number }> {
  if (installing.has(id)) throw refused('It is being installed already.');
  const stop = new AbortController();
  const work = fetchAndPlace(id, target, { ...o, signal: AbortSignal.any([stop.signal, ...(o.signal ? [o.signal] : [])]) });
  installing.set(id, { stop, end: work.then(() => {}, () => {}) });
  try {
    return await work;
  } catch (error) {
    throw inPlainWords(error, `“${target.package}” could not be installed.`);
  } finally {
    installing.delete(id);
  }
}

const installing = new Map<string, { stop: AbortController; end: Promise<void> }>();

/** Ends the installation of a program that is not wanted any more, and waits until nothing works on it. */
export async function stopInstalling(id: string): Promise<void> {
  const job = installing.get(id);
  job?.stop.abort();
  await job?.end;
}

async function fetchAndPlace(id: string, target: ProgramTarget, o: InstallOptions): Promise<{ bytes: number }> {
  const problem = programProblem(target, o.config);
  if (problem) throw refused(problem);
  const npm = findNpm();
  if (!npm) throw refused('npm was not found on this Mac. It comes with Node.');

  const dirs = programDirs(o.config, id);
  fs.mkdirSync(dirs.all, { recursive: true, mode: 0o700 });
  removeLeftovers(dirs.all, 'new-');
  // A folder of its own each time: an npm that lost the app goes on, and another process may install as well.
  const work = fs.mkdtempSync(path.join(dirs.all, 'new-'));
  const fresh = path.join(work, 'code');
  const box: ProgramBox = { codeDir: path.dirname(path.dirname(npm)), stateDir: work, internet: true, appDataDir: o.config.dataDir, machinesDir: o.config.paths.machinesDir };
  const run = async (...words: string[]): Promise<void> => {
    const child = await startInBox(box, [npm, ...words, ...npmOptions(work, o.registry ?? REGISTRY)]);
    endWithApp(child);
    const end = await untilEnded(child, INSTALL_LIMIT_MS, o.signal);
    if (end.stopped) throw new ServiceError('away', o.signal?.aborted ? 'It was stopped. Nothing was installed.' : 'npm took too long. Nothing was installed.');
    if (end.code !== 0) throw npmProblem(end.stderr, target);
  };
  const check = (file: string): void => {
    const found = lockProblem(readJson(path.join(fresh, file)), target, o.registry);
    if (found) throw refused(found);
  };
  try {
    fs.mkdirSync(fresh);
    fs.writeFileSync(path.join(fresh, 'package.json'), JSON.stringify({ private: true, dependencies: { [target.package]: target.version } }));
    await run('install', '--package-lock-only');
    check('package-lock.json');
    await run('ci');
    check('node_modules/.package-lock.json');
    if (!installedEntry(fresh, target.entry)) throw refused(`“${target.package}” has nothing that can be started.`);
    const bytes = sizeOf(fresh);
    fs.mkdirSync(dirs.state, { recursive: true, mode: 0o700 });
    replaceFolder(dirs.code, fresh, path.join(work, 'old'));
    // Only now, so that no call in between starts the old version again.
    await endProgram(id, o.db);
    return { bytes };
  } finally {
    removeFolder(work);
  }
}

/** Its settings, cache and records lie in the work folder. The owner's own settings for npm are not read. */
function npmOptions(work: string, registry: string): string[] {
  return [
    '--ignore-scripts', '--engine-strict', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error',
    // Its own waits between two tries add up to more than a minute.
    '--fetch-retry-mintimeout=1000', '--fetch-retry-maxtimeout=5000',
    `--registry=${registry}`, `--prefix=${path.join(work, 'code')}`, `--cache=${path.join(work, 'cache')}`,
    `--userconfig=${path.join(work, 'no-user-settings')}`, `--globalconfig=${path.join(work, 'no-global-settings')}`,
  ];
}

/** Puts `fresh` in the place of the old folder. That one goes back when this fails. */
function replaceFolder(place: string, fresh: string, aside: string): void {
  const hadOne = fs.existsSync(place);
  if (hadOne) fs.renameSync(place, aside);
  try {
    fs.renameSync(fresh, place);
  } catch (error) {
    if (hadOne) fs.renameSync(aside, place);
    throw error;
  }
}
