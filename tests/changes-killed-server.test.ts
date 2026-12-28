import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { inParallel } from '../src/server/changes/parallel.js';
import type { ChangeSet, FileRef } from '../src/shared/changes.js';
import { bootChanges, change, newFile } from './changes-engine.js';
import { openChanges, readFiles, writeFiles } from './changes-harness.js';
import type { ServerTask } from './changes-server-child.js';
import { bootEngine, closeAll } from './engine-harness.js';

/** The real server is killed while it writes files that a mock agent has suggested, and started again. */

type Sets = { changeSets: ChangeSet[] };

const OLD = { 'price.js': 'tax=1\n', 'old.html': '<p>old</p>\n', 'mine.txt': 'my own\n' };
/** The owner makes two of the changes that wait by hand. */
const BY_HAND = { 'price.js': 'tax=2\n', 'old.html': null };
const CHOSEN = ['lib/deep/new.js', 'src/cart.js', 'src/total.js'];

let place = '';
let thread = '';
let set: ChangeSet;
let files: FileRef[] = [];
let before: Record<string, string> = {};
let after: Record<string, string> = {};
const children = new Set<ChildProcess>();
const copies = new Set<string>();

beforeAll(async () => {
  place = newPlace();
  const t = await bootChanges({ root: place });
  writeFiles(t.projectDir, OLD);
  thread = t.conversation().id;
  t.h.script = (call) => {
    const mark = /@@\w{6}/.exec(call.system)![0];
    return [
      'Done.\n',
      change(call, 'src/cart.js', 'export const cart = [];', 'export const cart = [1];'),
      change(call, 'src/total.js', 'export const total = 0;', 'export const total = 1;'),
      newFile(call, 'lib/deep/new.js', 'new'),
      change(call, 'price.js', 'tax=1', 'tax=2'),
      `${mark} DELETE old.html`,
    ].join('\n');
  };
  const run = await t.start(thread, 'parallel', { selectedAgents: ['claude'] });
  await t.finish(run.id);
  set = (await t.api<Sets>(`/api/threads/${thread}/changes`)).body.changeSets[0]!;
  expect(set.files).toHaveLength(5);
  files = set.files.filter((file) => CHOSEN.includes(file.path)).map(({ path: name, digest }) => ({ path: name, digest }));
  for (const file of files) await t.api(`/api/changes/${set.id}/file`, 'POST', { ...file, keep: true });
  writeFiles(t.projectDir, BY_HAND);
  before = readFiles(t.projectDir);
  after = {
    ...before,
    'lib/deep/new.js': 'new\n',
    'src/cart.js': before['src/cart.js']!.replace('[]', '[1]'),
    'src/total.js': before['src/total.js']!.replace('0', '1'),
  };
  await closeAll();
  return () => fs.rmSync(place, { recursive: true, force: true });
}, 60_000);

afterEach(async () => {
  await closeAll();
  for (const child of children) child.kill('SIGKILL');
  for (const copy of copies) fs.rmSync(copy, { recursive: true, force: true, maxRetries: 3 });
  children.clear();
  copies.clear();
});

const newPlace = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-killed-server-')));

/** The data and the folder as they were before the server was asked to write. */
function copyOf(from: string): string {
  const root = newPlace();
  copies.add(root);
  fs.cpSync(from, root, { recursive: true });
  const { db } = openChanges(root);
  db.run('UPDATE projects SET path = ?', path.join(root, 'shop'));
  db.run('UPDATE change_sets SET folder_path = ?', path.join(root, 'shop'));
  db.close();
  return root;
}

async function serve(task: ServerTask) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--disable-warning=ExperimentalWarning', 'tests/changes-server-child.ts', JSON.stringify(task)],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  children.add(child);
  const ended = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const { value: url } = (await lines.next()) as { value: string };
  return {
    child,
    ended,
    /** How many steps the request took. */
    steps: async (): Promise<number> => Number((await lines.next()).value),
    /** Null when the server died before it answered. */
    ask: (what: 'apply' | 'undo'): Promise<number | null> =>
      fetch(`${url}/api/changes/${set.id}/${what}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(what === 'apply' ? { files } : {}),
      }).then((res) => res.status, () => null),
  };
}

/** Starts the app on what the killed one left, compares the folder with the data, and does it again. */
async function checkNextStart(root: string, what: 'apply' | 'undo', when: string): Promise<boolean> {
  const t = await bootEngine({ root });
  const [from, to] = what === 'apply' ? [before, after] : [after, before];
  const sets = (await t.api<Sets>(`/api/threads/${thread}/changes`)).body.changeSets;
  const ours = sets.find((one) => one.id === set.id)!;
  const isDone = ours.status === (what === 'apply' ? 'applied' : 'undone');
  expect(readFiles(t.projectDir), when).toEqual(isDone ? to : from);
  expect(fs.existsSync(path.join(t.projectDir, 'lib')), when).toBe((isDone ? to : from) === after);
  const shape = sets.map((one) => [one.status, one.files.length, one.blocked, one.note?.files ?? []]);
  const rest = ['open', 2, null, []];
  if (what === 'undo') expect(shape, when).toEqual([[isDone ? 'undone' : 'applied', 3, null, []], rest]);
  else expect(shape, when).toEqual(isDone ? [['applied', 3, null, []], rest] : [['open', 5, null, []]]);
  // Agents can work there again, and so can the owner.
  const again = await t.api<Sets>(`/api/changes/${set.id}/${what}`, 'POST', what === 'apply' ? { files } : {});
  expect(again.status, when).toBe(200);
  expect(readFiles(t.projectDir), when).toEqual(to);
  await t.close();
  return isDone;
}

describe.each(['apply', 'undo'] as const)('a server that is killed during %s', (what) => {
  let start = '';
  let steps = 0;
  beforeAll(async () => {
    start = copyOf(place);
    copies.delete(start);
    if (what === 'undo') {
      const t = await bootEngine({ root: start });
      expect((await t.api(`/api/changes/${set.id}/apply`, 'POST', { files })).status).toBe(200);
      await t.close();
    }
    const root = copyOf(start);
    const server = await serve({ root, killAt: 0 });
    expect(await server.ask(what)).toBe(200);
    steps = await server.steps();
    server.child.kill('SIGKILL');
    await server.ended;
    expect(readFiles(path.join(root, 'shop'))).toEqual(what === 'apply' ? after : before);
    return () => fs.rmSync(start, { recursive: true, force: true });
  }, 60_000);

  it('has everything as before or everything done at the next start', async () => {
    expect(steps).toBeGreaterThan(20);
    // The server of other tests goes through every step without a server. Here a few of them are enough.
    const moments = Array.from({ length: 8 }, (_, i) => 1 + Math.round((i * (steps - 1)) / 7));
    const done: boolean[] = [];
    await inParallel(moments, 2, async (killAt) => {
      const root = copyOf(start);
      const server = await serve({ root, killAt });
      expect(await server.ask(what), `step ${killAt}`).toBeNull();
      expect((await server.ended)[1]).toBe('SIGKILL');
      done.push(await checkNextStart(root, what, `step ${killAt} of ${steps}`));
    });
    expect(done).toContain(false);
  }, 120_000);

  it('also when it is killed from outside at any moment', async () => {
    await inParallel([0, 4, 9, 15], 2, async (ms) => {
      const root = copyOf(start);
      const server = await serve({ root, killAt: 0 });
      const answer = server.ask(what);
      await new Promise((resolve) => setTimeout(resolve, ms));
      server.child.kill('SIGKILL');
      await Promise.all([answer, server.ended]);
      await checkNextStart(root, what, `after ${ms} ms`);
    });
  }, 120_000);
});
