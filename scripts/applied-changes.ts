import fs from 'node:fs';
import { acquirePidLock, findRunningServer, releasePidLock } from '../src/server/boot.js';
import { FileChanges } from '../src/server/changes/service.js';
import type { AppliedSet } from '../src/server/changes/types.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import type { ApiErrorEnvelope } from '../src/shared/errors.js';

/** The commands about changes that the app wrote to a project folder. Part of `npm run projects`. */
export const APPLIED_USAGE = `
  npm run projects -- applied                       List the changes that are in your folders
  npm run projects -- undo <number>                 Put the files back as they were before
  npm run projects -- give-up <number>              End changes that got stuck, without writing
`;

type Command = 'applied' | 'undo' | 'give-up';
export const isAppliedCommand = (command: string): command is Command =>
  ['applied', 'undo', 'give-up'].includes(command);

/** An undo writes every file twice and waits for the disk. */
const ANSWER_WAIT_MS = 5 * 60 * 1000;

const say = (text: string): void => void process.stdout.write(`${text}\n`);
const countFiles = (n: number): string => (n === 1 ? '1 file' : `${n} files`);
const listFiles = (files: ReadonlyArray<{ path: string }>): string => files.map((file) => `\n  ${file.path}`).join('');

const STATUS: Partial<Record<AppliedSet['status'], string>> = {
  applying: ', stuck while it was written',
  undoing: ', stuck while it was put back',
};

function describe(set: AppliedSet): string {
  const state = STATUS[set.status] ?? (set.canUndo ? '' : ', too old to undo');
  const from = set.conversation === null ? 'from a deleted conversation' : `from “${set.conversation}”`;
  return `${set.number}  ${set.folderName}, ${new Date(set.decidedAt).toLocaleString()}, ${countFiles(set.files)}, ${from}${state}\n   ${set.folderPath}`;
}

/** The message of the app, with the files it names. */
function explain(error: { message: string; files?: ReadonlyArray<{ path: string }> }): Error {
  return new Error(`${error.message} Nothing was put back.${listFiles(error.files ?? [])}`);
}

/** Asks the running app: two programs must never write to a folder at the same time. */
async function askApp(config: AppConfig, set: AppliedSet): Promise<void> {
  const token = fs.readFileSync(config.paths.cliTokenPath, 'utf8').trim();
  const host = config.host === '::1' ? '[::1]' : '127.0.0.1';
  let res: Response;
  try {
    res = await fetch(`http://${host}:${config.port}/api/changes/${set.id}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AI-Collab-CLI-Token': token },
      body: '{}',
      signal: AbortSignal.timeout(ANSWER_WAIT_MS),
    });
  } catch {
    throw new Error('AI-Collab is running but did not answer. Look at the changes in the app, or try again.');
  }
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as ApiErrorEnvelope | null;
  throw body?.error ? explain(body.error) : new Error(`AI-Collab could not do it (${res.status}).`);
}

async function undo(config: AppConfig, repo: Repository, changes: FileChanges, set: AppliedSet): Promise<void> {
  if ((await findRunningServer(config.paths.pidLockPath)) !== null) await askApp(config, set);
  else {
    await alone(config, async () => {
      await changes.recover(set.id);
      // It was never written to the end, so there is nothing to undo.
      if (set.status === 'applying' && !isStuck(changes, set)) return;
      await changes.undo(set.id).catch((err: Error) => {
        throw explain(err);
      });
    });
  }
  const status = repo.db.get<{ status: string }>('SELECT status FROM change_sets WHERE id = ?', set.id)?.status;
  if (status !== 'undone' && status !== 'open') throw new Error(`“${set.folderName}” could not be written to the end. Try again.`);
  say(`${countFiles(set.files)} in “${set.folderName}” ${set.files === 1 ? 'is' : 'are'} as before.`);
}

async function giveUp(config: AppConfig, changes: FileChanges, set: AppliedSet): Promise<void> {
  if (set.status === 'applied') throw new Error('These changes are not stuck.');
  let done = false;
  if ((await findRunningServer(config.paths.pidLockPath)) === null) {
    await alone(config, async () => {
      await changes.recover(set.id);
      done = !isStuck(changes, set);
    });
  }
  if (done) return say(`The files in “${set.folderName}” could be put back after all. Nothing is stuck any more.`);
  const files = changes.giveUp(set.id);
  say(`Given up. Nothing was written. Some of these files in “${set.folderName}” may be changed and others not:${listFiles(files)}`);
}

const isStuck = (changes: FileChanges, set: AppliedSet): boolean =>
  changes.listApplied().some((now) => now.id === set.id && now.status !== 'applied');

/** Does `work` while the app cannot start. */
async function alone(config: AppConfig, work: () => Promise<void>): Promise<void> {
  await acquirePidLock(config.paths.pidLockPath);
  try {
    await work();
  } finally {
    releasePidLock(config.paths.pidLockPath);
  }
}

async function run(command: Command, args: readonly string[]): Promise<void> {
  const config = loadConfig();
  const client = new DbClient(config.paths.dbPath);
  try {
    const repo = new Repository(client);
    const logger = { info: () => {}, warn: () => {} };
    // Pages that connect later learn from the saved event that something changed.
    const changes = new FileChanges({ config, repo, logger, publish: (event) => repo.appendEvent(event) });
    const sets = changes.listApplied();
    if (command === 'applied') {
      return say(sets.length === 0 ? 'No changes by agents are in your folders.' : sets.map(describe).join('\n'));
    }
    const wanted = args.join(' ').trim();
    if (!/^\d+$/.test(wanted)) throw new Error(`Give the number from the list, for example: npm run projects -- ${command} 7`);
    const set = sets.find((one) => one.number === Number(wanted));
    if (!set) throw new Error(`There are no changes with the number ${wanted} in your folders. See: npm run projects -- applied`);
    await (command === 'undo' ? undo(config, repo, changes, set) : giveUp(config, changes, set));
  } finally {
    client.close();
  }
}

export async function runAppliedCommand(command: Command, args: readonly string[]): Promise<void> {
  try {
    await run(command, args);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
