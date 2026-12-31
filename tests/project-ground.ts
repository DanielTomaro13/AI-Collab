import fs from 'node:fs';
import path from 'node:path';
import { FileChanges } from '../src/server/changes/service.js';
import type { ChangeResult } from '../src/server/changes/types.js';
import type { ProjectRecord } from '../src/server/db/repo.js';
import type { Woken } from '../src/server/machines/holder.js';
import { MachineLine } from '../src/server/machines/line.js';
import type { Place } from '../src/server/machines/places/types.js';
import { createProject } from '../src/server/machines/project/index.js';
import { ProjectRows } from '../src/server/machines/project/rows.js';
import type { Project, ToldProject, TriedOf } from '../src/server/machines/project/types.js';
import type { ChangedFile, ChangeSet } from '../src/shared/changes.js';
import type { AnswerProject, MachineSize } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { ground, later, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';

/** A project folder, a pretend workspace and what lies between them, without a server and without AIs. */

/** A name is a file with this text, and one with `/` at the end a folder. */
export type Files = Record<string, string | Uint8Array>;
interface Begun {
  here: AnswerProject;
  told: ToldProject;
}

export function write(folder: string, files: Files): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(folder, name);
    fs.mkdirSync(name.endsWith('/') ? file : path.dirname(file), { recursive: true });
    if (!name.endsWith('/')) fs.writeFileSync(file, content);
  }
}

/** Every file below a folder with its text, without what Git keeps. */
export function read(folder: string): Record<string, string> {
  const found: Record<string, string> = {};
  const look = (below: string): void => {
    for (const entry of fs.readdirSync(path.join(folder, below), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = below + entry.name;
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) look(`${name}/`);
      else found[name] = entry.isSymbolicLink() ? '-> a link' : fs.readFileSync(path.join(folder, name), 'utf8');
    }
  };
  look('');
  return found;
}

/** Whether a text is anywhere in a folder, in a file or in the name of one. */
export function holds(folder: string, text: string): boolean {
  return fs.readdirSync(folder, { withFileTypes: true, recursive: true }).some((entry) => {
    if (entry.name.includes(text)) return true;
    return entry.isFile() && fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(text);
  });
}

/** Replaces requests of the line, for a workspace that does not say what is true. What it does not name is asked as ever. */
export type Lies = { [K in 'walk' | 'fill' | 'put' | 'pieces' | 'run']?: (real: MachineLine) => MachineLine[K] };

export interface Answer {
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
}

export interface ShopGround extends Ground {
  changes: FileChanges;
  project: Project;
  rows: ProjectRows;
  shop: ProjectRecord;
  /** The folder on the Mac. */
  mac: string;
  threadId: string;
  basesDir: string;
  /** How often a screen was told that something is another way now. */
  told: number;
  /** What it does not say truly from now on. */
  lies: Lies;
  tried: TriedOf;
  /** What the owner read while it went in. */
  doing: string[];
  addProject(name: string, files: Files): ProjectRecord;
  allow(agent: ProviderId, access: { files?: boolean; changes?: boolean }): void;
  /** A folder in the workspace that is there now. */
  work(...names: string[]): string;
  inside(...names: string[]): string;
  machine(): Promise<{ machineId: string; woken: Woken }>;
  /** It is switched off. Whoever needs it next switches it on. */
  sleep(): Promise<void>;
  /** The workspace is gone by itself. The next question gets another one. */
  lose(): Promise<void>;
  begin(agent?: ProviderId, o?: { withoutProject?: boolean; signal?: AbortSignal }): Promise<{ answer: Answer; begun: Begun | null }>;
  /** The answer begins to do something there. */
  step(answer: Answer): Promise<void>;
  /** One answer: `does` changes what it wants in the folder of the project. Gives what came back. */
  answer(does: (folder: string) => void, o?: { agent?: ProviderId; isStopped?: boolean }): Promise<ChangeResult | null>;
  end(answer: Answer, hadSteps?: boolean): Promise<ChangeResult | null>;
  find(): Promise<{ isNew: boolean }>;
  /** The changes that wait. */
  card(): ChangeSet | undefined;
  names(): string[];
  file(name: string): ChangedFile | undefined;
  /** The owner looks at these and applies them. */
  apply(...names: string[]): Promise<ChangeSet>;
}

export interface ShopOptions {
  media?: boolean;
  suggests?: boolean;
  isChosen?: boolean;
  /** Real workspaces in the place of pretended ones. */
  real?: { place: Place; size: MachineSize; answerMs: number };
}

export function shopGround(files: Files, o: ShopOptions = {}): ShopGround {
  const base = ground();
  const { config, repo, store, clock, logger } = base;
  const { place, size, answerMs } = o.real ?? { place: base.place, size: SIZE };
  const changes = new FileChanges({ config, repo, logger, publish: () => {}, isDeleting: () => false });
  const basesDir = path.join(config.dataDir, 'bases');
  const rows = new ProjectRows(base.db);
  let line: MachineLine | null = null;
  let nr = 0;

  const addProject = (name: string, content: Files): ProjectRecord => {
    const folder = path.join(base.root, 'folders', name);
    fs.mkdirSync(folder, { recursive: true });
    write(folder, content);
    const { id } = repo.createProject({ name, path: folder });
    repo.setProjectChanges(id, true);
    return repo.getProject(id)!;
  };
  const shop = addProject('shop', files);
  const threadId = base.thread('The shop');
  for (const agent of ['claude', 'grok'] as const) repo.setAccessLimit(agent, { web: true, files: true, changes: true });

  const project = createProject({
    repo, store, config, clock, logger, basesDir, changes, agents: () => ['claude', 'grok', 'antigravity'],
    triedOf: (...asked) => t.tried(...asked), changed: () => void (t.told += 1),
  });

  async function machine(): Promise<{ machineId: string; woken: Woken }> {
    let record = store.claim(threadId, 'aaaa', clock.now());
    const found = record.ref ? 'awake' as const : 'new' as const;
    if (!record.ref) {
      clock.at += 1;
      const ref = await place.make({ id: record.id, size });
      // A pretended one goes with its folder.
      if (o.real) later(async () => ((await place.list()).some((one) => one.ref === ref) ? place.remove(ref) : undefined));
      store.made(record.id, ref, size, clock.now());
      record = store.get(record.id)!;
      line = null;
    }
    const folders = place.folders(record.ref!);
    if (!line || line.ended) {
      await place.wake(record.ref!);
      line = await MachineLine.open(place.line(record.ref!), folders, { answerMs });
      const open = line;
      later(() => open.close());
    }
    const true_ = line;
    const seen = new Proxy(true_, {
      get(it, name) {
        const lie = (t.lies as Record<PropertyKey, ((real: MachineLine) => unknown) | undefined>)[name];
        const value: unknown = lie ? lie(it) : Reflect.get(it, name, it);
        return typeof value === 'function' ? (value as (...given: unknown[]) => unknown).bind(it) : value;
      },
    });
    return { machineId: record.id, woken: { line: seen, folders, found } };
  }

  const card = (): ChangeSet | undefined => changes.list(threadId).find(({ status }) => status === 'open');
  const t: ShopGround = Object.assign(base, {
    changes, project, rows, shop, mac: shop.path, threadId, basesDir, told: 0, lies: {}, doing: [], addProject, machine, card,
    tried: (() => null) as TriedOf,
    allow: (agent: ProviderId, access: { files?: boolean; changes?: boolean }) =>
      void repo.setAccessLimit(agent, { ...repo.getAccessLimit(agent), ...access }),
    work: (...names: string[]) => path.join(place.folders(store.ofThread(threadId)!.ref!).work, ...names),
    inside: (...names: string[]) => t.work(rows.get(threadId)!.inside!, ...names),
    async sleep() {
      await line?.close();
      await place.off(store.ofThread(threadId)!.ref!);
    },
    async lose() {
      const record = store.ofThread(threadId)!;
      await t.sleep();
      await place.remove(record.ref!);
      store.unmade(record.id);
    },
    async begin(agent: ProviderId = 'claude', { withoutProject, signal = new AbortController().signal } = {}) {
      nr += 1;
      const answer = { threadId, runId: `run-${nr}`, messageId: `message-${nr}`, agent };
      clock.at += 1_000;
      const it = await machine();
      const begun = await project.begin({ ...answer, ...it, withoutProject, signal, doing: (words) => void t.doing.push(words) });
      store.answerBegins({ ...answer, machineId: it.machineId, project: begun?.here }, clock.now());
      return { answer, begun: begun as Begun | null };
    },
    async step(answer: Answer) {
      const { machineId } = await machine();
      store.startStep({ ...answer, machineId, tool: 'workspace_run', why: 'Working', command: 'work' }, clock.now());
    },
    async end(answer: Answer, hadSteps = true) {
      clock.at += 1_000;
      const found = await project.end({ ...answer, ...(await machine()), hadSteps });
      store.answerEnds(answer.messageId, {}, clock.now());
      return found;
    },
    async answer(does: (folder: string) => void, { agent, isStopped = false }: { agent?: ProviderId; isStopped?: boolean } = {}) {
      const { answer } = await t.begin(agent);
      await t.step(answer);
      does(t.inside());
      return isStopped ? null : t.end(answer);
    },
    find: async () => project.lookNow({ threadId, ...(await machine()), signal: new AbortController().signal }),
    names: () => card()?.files.map((file) => file.path) ?? [],
    file: (name: string) => card()?.files.find((file) => file.path === name),
    async apply(...names: string[]) {
      const set = card()!;
      const chosen = set.files.filter((file) => names.length === 0 || names.includes(file.path)).map((file) => ({ path: file.path, digest: file.digest }));
      for (const one of chosen) changes.look(set.id, { ...one, keep: true });
      await changes.apply(set.id, chosen);
      // The changes go by the true clock.
      base.db.run('UPDATE change_sets SET decided_at = ? WHERE id = ?', clock.now(), set.id);
      return changes.list(threadId).find(({ id }) => id === set.id)!;
    },
  } satisfies Omit<ShopGround, keyof Ground>);
  if (o.isChosen !== false) void project.choose(threadId, { project: shop.id, media: o.media ?? false, suggests: o.suggests ?? true });
  return t;
}
