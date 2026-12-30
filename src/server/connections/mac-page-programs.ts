import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { KNOWN_SERVICES } from '../../shared/known-services.js';
import { expandHomeDir } from '../config.js';
import { isPrivateAddress } from '../security/private-address.js';
import { APP_NAMES, foundOn, readCommand, splitWords, type FoundProgram, type FoundWhat } from './found-here.js';
import { isObject } from './json-rpc.js';
import { orStopped, PageError, typedIn, wordsOf, type Desk, type Giving } from './mac-page-desk.js';
import type { Outcome } from './mac-page-jobs.js';
import { foundSheet, MOST_KEYS, programSheet, startsProgramSheet, type Draft } from './mac-page-program-views.js';
import { addressSheet, type Typed } from './mac-page-views.js';
import { installProgram, programProblem, resolvePackage, type ProgramTarget } from './program.js';
import { programDirs } from './program-files.js';
import type { ConnectionStore } from './store.js';
import { oneLine } from './tools.js';
import type { ConnectionRecord } from './types.js';
import { isUnfinished } from './words.js';

export interface ProgramSteps {
  resolvePackage: typeof resolvePackage;
  installProgram: typeof installProgram;
}
const REAL_STEPS: ProgramSteps = { resolvePackage, installProgram };

/** A path as it is typed, dropped or copied: with quotes, with `~`, or with a sign in front of each space. */
function readFolder(typed: string): string {
  const [word = ''] = /^["']/.test(typed) || /\\ /.test(typed) ? splitWords(typed) : [typed];
  const folder = expandHomeDir(word);
  try {
    if (fs.statSync(folder).isDirectory()) return fs.realpathSync.native(folder);
  } catch {
    throw new PageError(`There is no folder “${word}”, or the app may not open it.`);
  }
  throw new PageError(`“${word}” is a file. Choose a folder.`);
}

/** What a line for the Terminal begins with. Anything else is the name of a package. */
const STARTER = /^(?:.*\/)?(?:npx|npm|pnpm|yarn|bunx?|docker|podman|uvx?|pipx?|python[\d.]*|node|deno|tsx)$/;

function readProgram(typed: Typed): FoundProgram {
  const line = splitWords(typed.package ?? '');
  const what = STARTER.test(line[0] ?? '') ? readCommand(line[0]!, line.slice(1)) : readCommand('npx', line);
  if (what.kind === 'no') throw new PageError(line.length === 0 ? 'Enter its name first.' : what.why);
  if (what.kind === 'web') throw new PageError('This only leads to an address. Use “Another address” for it.');
  return what;
}

function readKeys(typed: Typed): Record<string, string> {
  const rows = Array.from({ length: MOST_KEYS }, (_, i) => [typed[`variable${i + 1}`]?.trim() ?? '', typed[`value${i + 1}`]?.trim() ?? '']);
  const half = rows.find(([name, value]) => Boolean(name) !== Boolean(value));
  if (half) throw new PageError(half[0] ? `Enter the key for “${half[0]}” too.` : 'Enter the name of the key too. The help page of the program says it.');
  return Object.fromEntries(rows.filter(([name]) => name));
}

/** What the form shows again for this program. The names of its keys are there, never the keys. */
function asTyped(program: FoundProgram, name: string): Typed {
  return {
    package: program.version === 'latest' ? program.package : `${program.package}@${program.version}`,
    folder: program.folder ?? '',
    tellFolder: program.tellFolder ? 'yes' : 'no',
    args: program.args.join('\n'),
    internet: 'yes',
    name,
    ...Object.fromEntries(program.variables.slice(0, MOST_KEYS).map((variable, i) => [`variable${i + 1}`, variable])),
  };
}
const withoutKeys = (typed: Typed): Typed => Object.fromEntries(Object.entries(typed).filter(([name]) => !/^value\d+$/.test(name)));

/** The program or one that it needs wants to run something of its own while it is installed. That is never done. */
function wantsOwnStep(codeDir: string): boolean {
  try {
    const { packages } = JSON.parse(fs.readFileSync(path.join(codeDir, 'node_modules/.package-lock.json'), 'utf8')) as { packages?: unknown };
    return isObject(packages) && Object.values(packages).some((entry) => isObject(entry) && entry.hasInstallScript === true);
  } catch {
    return false;
  }
}

export const isConnected = (store: ConnectionStore, what: FoundWhat): boolean =>
  store.list().filter((one) => !isUnfinished(one)).some(({ target }) =>
    what.kind === 'web' ? 'url' in target && target.url === what.url && !target.restInKeys : what.kind === 'program' && 'package' in target && target.package === what.package,
  );

/** Installing a program, and bringing over what the owner uses in other apps. */
export function programRoutes(app: Hono, desk: Desk, giving: Giving, home: string, steps: ProgramSteps = REAL_STEPS): void {
  const { base, config, db, store } = desk;
  /** With the keys that were typed. They leave this memory only for the file with the keys. */
  const drafts = new Map<string, Draft & { typed: Typed; keys: Record<string, string>; plugin: string | null }>();

  app.get('/new/program', (c) => {
    const { draft, plugin, ...typed } = c.req.query();
    return desk.show(c, programSheet(base, drafts.get(draft ?? '')?.typed ?? { ...typed, ...(plugin ? { plugin } : {}) }, desk.noteOf(c)));
  });

  const prepare = async (typed: Typed, keys: Record<string, string>, signal: AbortSignal): Promise<Outcome> => {
    const program = readProgram(typed);
    const folder = typed.folder?.trim() ? readFolder(typed.folder.trim()) : program.folder && readFolder(program.folder);
    const facts = await orStopped(steps.resolvePackage(program.package, program.version), signal);
    const words = (typed.args ?? '').split(/\r?\n/).map((word) => word.trim()).filter(Boolean);
    const target: ProgramTarget = {
      package: facts.name,
      version: facts.version,
      entry: facts.entry,
      args: [
        ...program.args.map((word) => (folder && word === program.folder ? folder : word)),
        ...words,
        ...(folder && typed.tellFolder === 'yes' ? [folder] : []),
      ],
      ...(folder ? { folder } : {}),
      internet: typed.internet === 'yes',
      variables: Object.keys(keys),
    };
    const problem = programProblem(target, config);
    if (problem) throw new PageError(problem);
    const draft = { id: randomUUID(), name: typed.name?.trim() || nameOf(facts.name), target, facts, typed: withoutKeys(typed), keys, plugin: typed.plugin || null };
    drafts.set(draft.id, draft);
    return { to: `/new/program/${draft.id}` };
  };

  app.post('/new/program', async (c) => {
    const sent = await typedIn(c);
    // A tick that is not set does not arrive at all.
    const typed: Typed = { ...sent, tellFolder: sent.tellFolder ?? 'no', internet: sent.internet ?? 'no' };
    return desk.work(c, 'Looking it up on npm', 'This takes a few seconds.', async (signal) => {
      try {
        return await prepare(typed, readKeys(typed), signal);
      } catch (error) {
        return { show: programSheet(base, withoutKeys(typed), { words: wordsOf(error) }) };
      }
    });
  });

  app.get('/new/program/:draft', (c) => {
    const draft = drafts.get(c.req.param('draft'));
    return draft ? desk.show(c, startsProgramSheet(base, draft)) : desk.go(c, '/new/program');
  });
  app.post('/new/program/:draft', (c) => {
    const draft = drafts.get(c.req.param('draft'));
    if (!draft) return desk.go(c, '/new/program');
    const { name, target, keys, plugin, typed } = draft;
    let ownStep = false;
    const next = { name, service: null, kind: 'program' as const, target, fromPlugin: plugin };
    return desk.work(c, `Installing ${oneLine(name, 50)}`, 'This can take a few minutes.', async (signal) => {
      const outcome = await giving.connect(next, target.variables.length > 0 ? { variables: keys } : {}, {
        signal,
        async prepare({ id }: ConnectionRecord) {
          await steps.installProgram(id, target, { config, db, signal });
          ownStep = wantsOwnStep(programDirs(config, id).code);
        },
        otherwise(problem) {
          const why = ownStep ? ' It wants to run a step of its own while it is installed. AI-Collab never allows that, so this may be the reason.' : '';
          return { show: programSheet(base, typed, { words: `${problem}${why}` }) };
        },
      });
      drafts.delete(draft.id);
      return outcome;
    });
  });

  // --- Found on this Mac ---

  app.get('/found', (c) => desk.show(c, foundSheet(base, foundOn(home), APP_NAMES, (what) => isConnected(store, what), desk.noteOf(c))));

  app.post('/found', async (c) => {
    const { id } = await typedIn(c);
    const found = foundOn(home).flatMap((one) => one.found).find((one) => one.id === id);
    if (!found || found.what.kind === 'no') return desk.go(c, '/found', { words: 'This is not there any more.' });
    return bringOver(c, desk, giving, found.name, found.what, '/found');
  });
}

/**
 * Goes on with the same steps as for everything else, for what stands in another app or in a plugin. `backTo` is where
 * the owner came from.
 */
export function bringOver(c: Context, desk: Desk, giving: Giving, name: string, what: Exclude<FoundWhat, { kind: 'no' }>, backTo: string, plugin?: string): Response | Promise<Response> {
  const { base } = desk;
  const from: Typed = plugin ? { plugin } : {};
  if (what.kind === 'program') {
    const remark = [what.remark ?? '', what.variables.length > 0 ? `Enter its ${plugin ? 'keys' : 'keys once more, so that AI-Collab has its own'}.` : ''].filter(Boolean).join(' ');
    return desk.show(c, programSheet(base, { ...asTyped(what, name), ...from }, remark ? { words: remark, kind: 'info' } : null));
  }
  const { protocol, hostname } = new URL(what.url);
  const atHome = protocol === 'http:' || !hostname.includes('.') || (/^[\d.]+$|^\[/.test(hostname) && isPrivateAddress(hostname.replace(/^\[|\]$/g, '')));
  const known = KNOWN_SERVICES.find(({ url }) => url === what.url);
  if (what.holdsKey || atHome) {
    const words = what.holdsKey ? 'Its address holds a key, so it was not taken. Paste the whole address here once more.' : 'Look at its address, and then connect it.';
    return desk.show(c, addressSheet(base, { address: what.holdsKey ? '' : what.url, name, home: atHome ? 'yes' : '', ...from }, { words, kind: 'info' }));
  }
  return desk.work(c, `Connecting ${oneLine(name, 50)}`, 'This takes a few seconds.', (signal) =>
    giving.connect({ name: known?.name ?? name, service: known?.key ?? null, kind: 'web', target: { url: what.url }, fromPlugin: plugin ?? null }, {}, {
      signal,
      otherwise: (problem) => ({ to: desk.pathWith(backTo, { words: `${oneLine(name, 50)}: ${problem}` }) }),
    }),
  );
}

/** `@example/server-files` is called "files". */
const nameOf = (packageName: string): string => {
  const [last = ''] = packageName.split('/').slice(-1);
  const short = last.replace(/^(?:mcp-server-|server-|mcp-)|(?:-mcp-server|-mcp|-server)$/g, '') || last;
  return `${short.charAt(0).toUpperCase()}${short.slice(1)}`;
};
