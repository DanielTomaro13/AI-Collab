import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { copiesDirFor } from '../src/server/changes/copies-dir.js';
import { FileChanges } from '../src/server/changes/service.js';
import type { ChangeResult, ChangeRun } from '../src/server/changes/types.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository, type AppendEventInput, type ProjectRecord } from '../src/server/db/repo.js';
import type { ChangedFile, ChangeSet, FileRef } from '../src/shared/changes.js';
import type { ProviderId } from '../src/shared/types.js';
import { NO_ENV_FILE } from './no-env-file.js';

/** A project folder and the real service for changes to it, without the server and without agents. */

/** One file of an answer: a new text, null to delete it, or lines that are replaced. */
export type Edit = string | null | { old: string; text: string };

export function configFor(root: string): AppConfig {
  return loadConfig(
    { AI_COLLAB_DATA_DIR: path.join(root, 'app/data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox') },
    { envFilePath: null, baseEnv: {} },
  );
}

/** Opens the data in `root`, as a start of the app does. */
export function openChanges(root: string) {
  const config = configFor(root);
  const db = new DbClient(config.paths.dbPath);
  const repo = new Repository(db);
  const events: AppendEventInput[] = [];
  const warnings: string[] = [];
  const deleting = new Set<string>();
  const service = new FileChanges({
    config,
    repo,
    logger: { info: () => {}, warn: (what, fields) => void warnings.push(`${what} ${JSON.stringify(fields)}`) },
    publish: (event) => events.push(event),
    isDeleting: (threadId) => deleting.has(threadId),
  });
  return { root, config, db, repo, events, warnings, deleting, service, copies: copiesDirFor(config.sandboxDir) };
}
export type Changes = ReturnType<typeof openChanges>;

export function makeRoot(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-service-')));
}

export function writeFiles(folder: string, files: Record<string, string | null>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(folder, name);
    if (text === null) fs.rmSync(file);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
}

/** All files of a folder with their texts. */
export function readFiles(folder: string): Record<string, string> {
  const names = (fs.readdirSync(folder, { recursive: true }) as string[]).sort();
  return Object.fromEntries(
    names
      .filter((name) => fs.statSync(path.join(folder, name)).isFile())
      .map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]),
  );
}

export function addProject(c: Changes, name: string, files: Record<string, string>, changes = true): ProjectRecord {
  const folder = path.join(c.root, name);
  fs.mkdirSync(folder, { recursive: true });
  writeFiles(folder, files);
  const project = c.repo.createProject({ name, path: folder });
  c.repo.setProjectChanges(project.id, changes);
  return c.repo.getProject(project.id)!;
}

let runs = 0;
export const newRunId = (): string => `run-${process.pid}-${(runs += 1)}`;

export function openRun(c: Changes, threadId: string, project: ProjectRecord, runId = newRunId()): Promise<ChangeRun> {
  return c.service.openRun({ threadId, runId, project, signal: new AbortController().signal });
}

/** The blocks of an answer, written the way the rules ask for. */
export function blocksFor(rules: string, edits: Record<string, Edit>, about = ''): string {
  const mark = /@@\w+/.exec(rules)![0];
  const lines = Object.entries(edits).flatMap(([name, edit]) => {
    const what = about ? [`${mark} ABOUT ${name}: ${about}`] : [];
    if (edit === null) return [...what, `${mark} DELETE ${name}`];
    if (typeof edit === 'string') return [...what, `${mark} NEW ${name}`, ...textLines(edit), `${mark} END`];
    return [...what, `${mark} CHANGE ${name}`, ...textLines(edit.old), `${mark} TO`, ...textLines(edit.text), `${mark} END`];
  });
  return `I suggest this.\n\n${lines.join('\n')}\n`;
}
const textLines = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

let messages = 0;
/** One answer that changes files. */
export async function suggest(
  run: ChangeRun,
  agent: ProviderId,
  edits: Record<string, Edit>,
  o: { may?: () => boolean; about?: string; messageId?: string } = {},
): Promise<ChangeResult> {
  const turn = run.startTurn({
    messageId: o.messageId ?? `message-${(messages += 1)}`, agent, changes: true, asText: false, may: o.may ?? (() => true),
  });
  turn.take(blocksFor(turn.rules, edits, o.about));
  return turn.commit();
}

/** A whole run with one answer. */
export async function runWith(
  c: Changes, threadId: string, project: ProjectRecord, edits: Record<string, Edit>, agent: ProviderId = 'claude',
): Promise<ChangeResult> {
  const run = await openRun(c, threadId, project);
  if (run.problem) throw new Error(`No copy: ${run.problem}`);
  const result = await suggest(run, agent, edits);
  await run.close();
  return result;
}

export const openSet = (c: Changes, threadId: string): ChangeSet =>
  c.service.list(threadId).find((set) => set.status === 'open')!;
export const fileOf = (set: ChangeSet, name: string): ChangedFile => set.files.find((file) => file.path === name)!;

/** The owner taps Good for these files, or for all. Returns what an apply sends. */
export function good(c: Changes, set: ChangeSet, names = set.files.map((file) => file.path)): FileRef[] {
  return names.map((name) => {
    const { path: file, digest } = fileOf(set, name);
    c.service.look(set.id, { path: file, digest, keep: true });
    return { path: file, digest };
  });
}

/** What a refusal says: its code, and the files with their reasons. */
export async function refusal(work: Promise<unknown> | (() => unknown)): Promise<{ code: string; files?: Record<string, string> }> {
  try {
    await (typeof work === 'function' ? work() : work);
  } catch (err) {
    const { code, files } = err as { code: string; files?: Array<{ path: string; why: string }> };
    return { code, ...(files ? { files: Object.fromEntries(files.map((file) => [file.path, file.why])) } : {}) };
  }
  throw new Error('It was not refused.');
}

/** Runs a command of the owner on the Mac, `npm run projects -- ...` unless `file` names another one. */
export function script(root: string, args: string[], port = '0', file = 'scripts/projects.ts'): Promise<{ ok: boolean; said: string }> {
  return promisify(execFile)(process.execPath, ['--import', 'tsx', file, ...args], {
    env: {
      ...NO_ENV_FILE, PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, PORT: port,
      AI_COLLAB_DATA_DIR: path.join(root, 'app/data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
    },
  }).then(
    ({ stdout }) => ({ ok: true, said: stdout }),
    (err: { stderr: string }) => ({ ok: false, said: err.stderr.replace(/^\(.*\n/gm, '') }),
  );
}
