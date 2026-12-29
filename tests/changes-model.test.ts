import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileRef } from '../src/shared/changes.js';
import { makeRoot, openChanges, openRun, type Changes } from './changes-harness.js';
import {
  byHand, furnish, lookAt, oneOf, pick, Picture, randomFrom, savedIn, statusIn, workOn, type Random, type Report,
} from './changes-model.js';

/*
 * Random work of agents and of the owner, compared after every step with a simple picture of what has
 * to be in the folder and in the database. A failure names its seed; `AI_COLLAB_MODEL_SEED=<number>`
 * plays only that one, and `AI_COLLAB_MODEL_GAMES=<number>` plays more of them.
 */
const ONLY = process.env.AI_COLLAB_MODEL_SEED;
const seeds = (first: number, count: number): number[] =>
  ONLY ? [Number(ONLY)] : Array.from({ length: Number(process.env.AI_COLLAB_MODEL_GAMES ?? count) }, (_, i) => first + i);

/** Something that is done, and how the picture changes by it. */
interface Deed {
  what: string;
  act: () => Promise<(picture: Picture) => void>;
}

/** What the owner can ask of the app. */
interface App {
  work(thread: string, seed: number): Promise<Report>;
  look(set: string, file: FileRef & { keep: boolean }): Promise<boolean>;
  apply(set: string, files: FileRef[]): Promise<boolean>;
  undo(set: string): Promise<boolean>;
  discard(set: string): Promise<boolean>;
}

const roots: string[] = [];
const children = new Set<ChildProcess>();
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

class Game {
  readonly root = makeRoot();
  readonly folder = path.join(this.root, 'shop');
  readonly outside = path.join(this.root, 'outside');
  readonly database = path.join(this.root, 'app/data/ai-collab.db');
  readonly random: Random;
  readonly log: string[] = [];
  readonly threads: string[] = [];
  picture: Picture;
  private readonly around: string;
  /** What went through, to see that a game was worth it. */
  readonly done = { applied: 0, undone: 0, refused: 0, together: 0, killed: 0, half: 0 };

  constructor(readonly seed: number) {
    roots.push(this.root);
    this.random = randomFrom(seed);
    for (const place of [this.folder, this.outside]) fs.mkdirSync(place);
    furnish(this.folder, this.outside);
    this.picture = new Picture(lookAt(this.folder));
    this.around = this.lookAround();
    const c = openChanges(this.root);
    const project = c.repo.createProject({ name: 'Shop', path: this.folder });
    c.repo.setProjectChanges(project.id, true);
    for (const agent of ['claude', 'grok'] as const) c.repo.setAccessLimit(agent, { web: false, files: true, changes: true });
    for (let i = 0; i < 3; i += 1) {
      this.threads.push(c.repo.createThread({ title: `Talk ${i}`, workspaceId: project.id, changeFiles: true }).id);
    }
    c.db.close();
  }

  /** Everything that lies beside the folder. */
  private lookAround(): string {
    return JSON.stringify([[...lookAt(this.outside)], fs.readdirSync(this.root).filter((name) => ['shop', 'outside'].includes(name))]);
  }

  say(what: string): void {
    this.log.push(what);
  }

  saved = (thread: string) => savedIn(this.database, thread);
  openOf = (thread: string) => this.saved(thread).find((set) => set.status === 'open');

  check(): void {
    expect(Object.fromEntries(lookAt(this.folder)), 'the folder').toEqual(Object.fromEntries(this.picture.folder));
    expect(this.lookAround(), 'outside of the folder').toBe(this.around);
    for (const thread of this.threads) {
      const sets = this.saved(thread);
      const waiting = this.picture.waiting.get(thread);
      expect(sets.filter((set) => set.status === 'open').map((set) => [set.id, set.rows]), 'what waits')
        .toEqual(waiting ? [[waiting.id, waiting.rows]] : []);
      expect(sets.filter((set) => !['open', 'applied', 'undone'].includes(set.status))).toEqual([]);
    }
    for (const set of this.picture.applied) {
      expect(statusIn(this.database, set.id)).toBe(set.undone ? 'undone' : 'applied');
    }
  }

  /** What the owner sends for some files, now and then also for some that he should not. */
  choose(thread: string): FileRef[] {
    const rows = [...this.picture.rowsOf(thread).values()];
    const fine = rows.filter((row) => row.seen && !row.leftOut && !row.clash);
    const wanted = this.random() < 0.1 ? pick(this.random, rows, 0.5) : pick(this.random, fine, 0.75);
    return wanted.map(({ path: name, digest }) => ({ path: name, digest }));
  }

  private threadWith(): string | null {
    const some = this.threads.filter((thread) => this.picture.waiting.has(thread));
    return some.length > 0 ? oneOf(this.random, some) : null;
  }

  async work(app: App, thread = oneOf(this.random, this.threads)): Promise<void> {
    const seed = this.seed * 1000 + this.log.length;
    this.say(`work ${seed} in ${this.threads.indexOf(thread)}`);
    const report = await app.work(thread, seed);
    this.picture.suggested(thread, report, this.openOf(thread));
  }

  async look(app: App): Promise<void> {
    const thread = this.threadWith();
    if (!thread) return this.work(app);
    const set = this.picture.waiting.get(thread)!;
    for (const row of pick(this.random, [...set.rows.values()], 0.7)) {
      const keep = this.random() < 0.85;
      const isOld = this.random() < 0.05;
      const digest = isOld ? 'f'.repeat(64) : row.digest;
      const worked = await app.look(set.id, { path: row.path, digest, keep });
      this.say(`look at ${row.path}, ${keep ? 'good' : 'leave out'}: ${worked}`);
      expect(worked).toBe(!isOld && !(keep && row.clash));
      if (worked) this.picture.looked(thread, row.path, keep);
    }
  }

  async apply(app: App): Promise<void> {
    const thread = this.threadWith();
    const files = thread ? this.choose(thread) : [];
    if (!thread || files.length === 0) return this.look(app);
    const worked = await app.apply(this.picture.waiting.get(thread)!.id, files);
    this.say(`apply ${files.map((file) => file.path).join(', ')}: ${worked}`);
    this.done[worked ? 'applied' : 'refused'] += 1;
    this.picture.appliedFiles(thread, files, worked, this.openOf(thread));
  }

  toUndo() {
    const some = this.picture.applied.filter((set) => !set.undone);
    // The last one is the most likely, but not the only one.
    return this.random() < 0.6 ? some.at(-1) : some.length > 0 ? oneOf(this.random, some) : undefined;
  }

  async undo(app: App): Promise<void> {
    const set = this.toUndo();
    if (!set) return this.apply(app);
    const worked = await app.undo(set.id);
    this.say(`undo ${[...set.rows.keys()].join(', ')}: ${worked}`);
    this.done[worked ? 'undone' : 'refused'] += 1;
    this.picture.undoneFiles(set, worked);
  }

  byHand(): void {
    const { what, act } = byHand(this.random, this.folder, this.picture, this.outside);
    this.say(what);
    act();
    this.picture.folder = lookAt(this.folder);
  }

  async discard(app: App): Promise<void> {
    const thread = this.threadWith();
    if (!thread) return this.work(app);
    this.say(`throw away in ${this.threads.indexOf(thread)}`);
    expect(await app.discard(this.picture.waiting.get(thread)!.id)).toBe(true);
    this.picture.discarded(thread);
  }

  /** Two things at the same moment. The result has to be the same as of one after the other. */
  async together(app: App): Promise<void> {
    const thread = this.threadWith();
    const files = thread ? this.choose(thread) : [];
    if (!thread || files.length === 0) return this.look(app);
    const { id } = this.picture.waiting.get(thread)!;
    const what = `apply ${files.map((file) => file.path).join(', ')}`;
    const other = this.another(app, thread);
    if (!other) return this.apply(app);
    this.say(`${what}, and at the same time ${other.what}`);
    this.done.together += 1;
    const wait = this.random() * 12;
    const [worked, seeOther] = await Promise.all([
      app.apply(id, files),
      new Promise((resolve) => setTimeout(resolve, wait)).then(other.act),
    ]);
    this.say(`  applied: ${worked}`);
    const now = Object.fromEntries(lookAt(this.folder));
    const seeMine = (picture: Picture): void => picture.appliedFiles(thread, files, worked, this.openOf(thread));
    const wrong: unknown[] = [];
    for (const order of [[seeMine, seeOther], [seeOther, seeMine]]) {
      const picture = this.picture.copy();
      try {
        for (const see of order) see(picture);
        expect(now).toEqual(Object.fromEntries(picture.folder));
        this.picture = picture;
        return;
      } catch (err) {
        wrong.push(err);
      }
    }
    throw new Error(`Neither one after the other nor the other way round:\n${wrong.map(String).join('\n--\n')}`);
  }

  /** Something else that is done in the same moment. */
  private another(app: App, thread: string): Deed | null {
    const elsewhere = this.threads.find((one) => one !== thread && this.picture.waiting.has(one));
    const what = this.random();
    if (what < 0.25) {
      const files = elsewhere ? this.choose(elsewhere) : [];
      if (!elsewhere || files.length === 0) return null;
      const { id } = this.picture.waiting.get(elsewhere)!;
      return {
        what: `apply ${files.map((file) => file.path).join(', ')}`,
        act: async () => {
          const worked = await app.apply(id, files);
          return (picture) => picture.appliedFiles(elsewhere, files, worked, this.openOf(elsewhere));
        },
      };
    }
    if (what < 0.45) {
      const set = this.toUndo();
      if (!set) return null;
      return {
        what: `undo ${[...set.rows.keys()].join(', ')}`,
        act: async () => {
          const worked = await app.undo(set.id);
          return (picture) => picture.undoneFiles(set, worked);
        },
      };
    }
    if (what < 0.65) {
      const other = this.threads.find((one) => one !== thread)!;
      const seed = this.seed * 1000 + this.log.length;
      return {
        what: `work ${seed} in ${this.threads.indexOf(other)}`,
        act: async () => {
          const report = await app.work(other, seed);
          return (picture) => picture.suggested(other, report, this.openOf(other));
        },
      };
    }
    const hand = byHand(this.random, this.folder, this.picture, this.outside);
    if (!/^(?:edit|empty|delete|picture in) /.test(hand.what)) return null;
    return {
      what: hand.what,
      act: async () => {
        try {
          hand.act();
        } catch {
          // The file is gone in this moment, because it is one of those that are deleted.
          return () => {};
        }
        const entry = lookAt(this.folder).get(hand.name);
        return (picture) => picture.changedByHand(hand.name, entry);
      },
    };
  }

  async step(app: App): Promise<void> {
    const what = this.random();
    if (what < 0.08) await this.together(app);
    else if (what < 0.24) await this.work(app);
    else if (what < 0.46) await this.look(app);
    else if (what < 0.66) await this.apply(app);
    else if (what < 0.8) await this.undo(app);
    else if (what < 0.98) this.byHand();
    else await this.discard(app);
    this.check();
  }

  /** Runs `play`, and says on a failure what led to it. */
  async tell(play: () => Promise<void>): Promise<void> {
    try {
      await play();
    } catch (err) {
      (err as Error).message = `Seed ${this.seed}, after:\n  ${this.log.slice(-25).join('\n  ')}\n${(err as Error).message}`;
      throw err;
    }
  }
}

/** The real server as a program of its own, which can be killed at any moment. */
class Server implements App {
  private child!: ChildProcess;
  private url = '';

  constructor(private readonly root: string) {}

  async start(): Promise<void> {
    this.child = spawn(
      process.execPath,
      ['--import', 'tsx', '--disable-warning=ExperimentalWarning', 'tests/changes-model-child.ts', this.root],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    children.add(this.child);
    const { value } = (await createInterface({ input: this.child.stdout! })[Symbol.asyncIterator]().next()) as { value: string };
    this.url = value;
  }

  async end(signal: 'SIGKILL' | 'SIGTERM'): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const ended = once(this.child, 'exit');
      this.child.kill(signal);
      await ended;
    }
    children.delete(this.child);
  }

  /** Null when there is no answer, because the server was killed. */
  private async call(method: string, route: string, body: unknown = {}): Promise<{ status: number; body: unknown } | null> {
    try {
      const res = await fetch(`${this.url}${route}`, {
        method,
        ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      return { status: res.status, body: await res.json() };
    } catch {
      return null;
    }
  }

  private async yes(method: string, route: string, body?: unknown): Promise<boolean> {
    const answer = await this.call(method, route, body);
    if (answer && ![200, 409].includes(answer.status)) throw new Error(`${method} ${route}: ${JSON.stringify(answer)}`);
    return answer?.status === 200;
  }

  async work(thread: string, seed: number): Promise<Report> {
    const agent = seed % 2 === 0 ? 'claude' : 'grok';
    const body = { content: `Please do WORK-${seed}`, mode: 'parallel', routing: 'manual', selectedAgents: [agent] };
    const started = await this.call('POST', `/api/threads/${thread}/runs`, body);
    if (started && started.status !== 202) throw new Error(JSON.stringify(started));
    for (let answer = started; answer; ) {
      answer = await this.call('GET', `/api/threads/${thread}`);
      const runs = (answer?.body as { runs: Array<{ status: string }> } | undefined)?.runs ?? [];
      if (answer && runs.every((run) => !['queued', 'running'].includes(run.status))) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.report(seed);
  }

  report(seed: number): Report {
    const file = path.join(this.root, `work-${seed}.json`);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Report) : { seen: {}, made: {} };
  }

  look = (set: string, file: FileRef & { keep: boolean }) => this.yes('POST', `/api/changes/${set}/file`, file);
  apply = (set: string, files: FileRef[]) => this.yes('POST', `/api/changes/${set}/apply`, { files });
  undo = (set: string) => this.yes('POST', `/api/changes/${set}/undo`);
  discard = (set: string) => this.yes('DELETE', `/api/changes/${set}`);
}

/** A game with the real server, which is killed again and again. */
class KillingGame extends Game {
  readonly server = new Server(this.root);

  /**
   * Does something, and kills the server at some moment: by the clock, or by the number of steps to
   * files. A file that is there is opened twice, a new text takes four steps beside its file, and only
   * then the files themselves are exchanged, in one or two steps each. Most kills are for these.
   */
  private async killDuring(what: () => Promise<unknown>, moves: ReadonlyArray<{ from: string | null; to: string | null }> = []): Promise<void> {
    const bySteps = moves.length > 0 && this.random() < 0.85;
    if (bySteps) {
      const first = moves.reduce((sum, { from, to }) => sum + (from === null ? 0 : 2) + (to === null ? 0 : 4), 1);
      const step = this.random() < 0.7 ? first + this.random() * (2 * moves.length + 2) : 1 + this.random() * 2 * first;
      fs.writeFileSync(path.join(this.root, 'die'), String(Math.floor(step)));
    }
    const work = what();
    if (bySteps) await work;
    else await new Promise((resolve) => setTimeout(resolve, this.random() * 25));
    await this.server.end('SIGKILL');
    await work;
    fs.rmSync(path.join(this.root, 'die'), { force: true });
    this.done.killed += 1;
  }

  /** The folder right after the server died: each of these files is old or new, everything else is as it was. */
  private checkHalf(id: string, from: Picture, to: Picture, names: readonly string[]): void {
    const now = lookAt(this.folder);
    const isAt = (picture: Picture) => names.every((name) => JSON.stringify(now.get(name)) === JSON.stringify(picture.folder.get(name)));
    if (!isAt(from) && !isAt(to)) this.done.half += 1;
    for (const name of new Set([...now.keys(), ...from.folder.keys(), ...to.folder.keys()])) {
      if (new RegExp(`(?:^|/)\\.ai-collab-${id}-\\d+\\.tmp$`).test(name)) continue;
      const [old, next] = [from.folder.get(name), to.folder.get(name)];
      const isWritten = names.includes(name) || (old ?? next)?.kind === 'folder';
      const may = isWritten ? [old, next] : [old];
      expect(may, `${name} after the server was killed`).toContainEqual(now.get(name));
    }
  }

  /**
   * While the app is off, the owner works on. Afterwards the app has to leave that alone. Only when he
   * makes the very text that was being written, nobody can tell whose it is, and it is taken back, too.
   */
  private async startAgain(from: Picture, to: Picture, names: readonly string[], isDone: () => boolean): Promise<void> {
    const half = lookAt(this.folder);
    const hand = this.random() < 0.5 ? byHand(this.random, this.folder, this.picture, this.outside) : null;
    if (hand) {
      this.say(`${hand.what}, while the app is off`);
      try {
        hand.act();
      } catch {
        // The file or its folder is not there right now.
      }
    }
    const now = lookAt(this.folder);
    await this.server.start();
    const goal = isDone() ? to : from;
    this.picture.applied = goal.applied;
    this.picture.waiting = goal.waiting;
    this.picture.folder = new Map(goal.folder);
    for (const name of new Set([...half.keys(), ...now.keys()])) {
      if (JSON.stringify(half.get(name)) === JSON.stringify(now.get(name))) continue;
      const [entry, old, next] = [now.get(name), goal.folder.get(name), to.folder.get(name)];
      const textOf = (one: typeof entry) => (one?.kind === 'file' ? one.text : one?.kind);
      if (goal === to || !names.includes(name) || textOf(entry) !== textOf(next)) this.picture.changedByHand(name, entry);
      else if (old?.kind === 'file' && entry?.kind === 'file') this.picture.folder.set(name, { ...old, mode: entry.mode });
    }
    if (goal === from) {
      const planned = [...to.folder].filter(([name, entry]) => entry.kind === 'folder' && !from.folder.has(name));
      this.picture.removeEmpty(planned.map(([name]) => name));
    }
  }

  /** The owner looks at the largest set and says yes to all of it. */
  async killedApply(): Promise<void> {
    const count = (one: string): number => [...this.picture.rowsOf(one).values()].filter((row) => !row.clash).length;
    const thread = this.threads.toSorted((a, b) => count(b) - count(a))[0]!;
    if (count(thread) < 2) return this.work(this.server, thread);
    const { id, rows } = this.picture.waiting.get(thread)!;
    const files = [...rows.values()].filter((row) => !row.clash).map(({ path: name, digest }) => ({ path: name, digest }));
    for (const file of files) {
      expect(await this.server.look(id, { ...file, keep: true })).toBe(true);
      this.picture.looked(thread, file.path, true);
    }
    const [from, to] = [this.picture.copy(), this.picture.copy()];
    if (!files.every((file) => from.fits(rows.get(file.path)!))) return this.apply(this.server);
    this.say(`apply ${files.map((file) => file.path).join(', ')}, killed`);
    const chosen = new Map(files.map(({ path: name }) => [name, rows.get(name)!]));
    to.write(id, chosen);
    const moves = [...chosen.values()].map(({ before, after }) => ({ from: before, to: after }));
    await this.killDuring(() => this.server.apply(id, files), moves);
    this.checkHalf(id, from, to, [...chosen.keys()]);
    const rest = this.openOf(thread);
    if (statusIn(this.database, id) === 'open') to.folder = new Map(from.folder);
    if (rest && rest.id !== id) to.waiting.set(thread, rest);
    else to.waiting.delete(thread);
    await this.startAgain(from, to, [...chosen.keys()], () => statusIn(this.database, id) === 'applied');
    this.say(`  is ${statusIn(this.database, id)}`);
  }

  async killedUndo(): Promise<void> {
    const some = this.picture.applied.filter((one) => !one.undone && this.picture.canUndo(one));
    const set = some.toSorted((a, b) => b.rows.size - a.rows.size)[0];
    if (!set) return this.undo(this.server);
    const [from, to] = [this.picture.copy(), this.picture.copy()];
    this.say(`undo ${[...set.rows.keys()].join(', ')}, killed`);
    to.undoneFiles(set, true);
    const moves = [...set.rows.values()].map(({ before, after }) => ({ from: after, to: before }));
    await this.killDuring(() => this.server.undo(set.id), moves);
    this.checkHalf(set.id, from, to, [...set.rows.keys()]);
    await this.startAgain(from, to, [...set.rows.keys()], () => statusIn(this.database, set.id) === 'undone');
    this.say(`  is ${statusIn(this.database, set.id)}`);
  }

  async killedWork(): Promise<void> {
    const thread = oneOf(this.random, this.threads);
    const seed = this.seed * 1000 + this.log.length;
    this.say(`work ${seed} in ${this.threads.indexOf(thread)}, killed`);
    const old = this.picture.rowsOf(thread);
    await this.killDuring(() => this.server.work(thread, seed));
    expect(Object.fromEntries(lookAt(this.folder)), 'the folder after an agent was killed').toEqual(Object.fromEntries(this.picture.folder));
    const report = this.server.report(seed);
    const saved = this.openOf(thread);
    // Either the answer came through as a whole, or nothing of it is there.
    const came = Object.entries(report.made).some(([name, text]) => {
      const row = saved?.rows.get(name);
      return row && row.after === text && old.get(name)?.after !== text;
    });
    if (came) this.picture.suggested(thread, report, saved);
    else this.picture.renewed(thread, saved);
    await this.server.start();
  }

  override async step(): Promise<void> {
    const what = this.random();
    if (what < 0.17) await this.killedApply();
    else if (what < 0.3) await this.killedUndo();
    else if (what < 0.33) await this.killedWork();
    else if (what < 0.34) {
      this.say('start the app again');
      await this.server.end('SIGTERM');
      await this.server.start();
    } else return super.step(this.server);
    this.check();
  }

  override check(): void {
    super.check();
    const copies = path.join(this.root, 'copies-sandbox');
    const left = fs.existsSync(copies) ? fs.readdirSync(copies, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : [];
    expect(left, 'copies that are left').toEqual([]);
  }
}

/** The service alone, without a server. */
function serviceOf(c: Changes): App {
  const yes = (work: () => unknown): Promise<boolean> =>
    Promise.resolve().then(work).then(() => true, (err: { status?: number }) => {
      if (err.status !== 409) throw err;
      return false;
    });
  return {
    async work(thread, seed) {
      const project = c.repo.listProjects()[0]!;
      const run = await openRun(c, thread, project);
      expect(run.problem).toBeNull();
      const agent = seed % 2 === 0 ? 'claude' : 'grok';
      const turn = run.startTurn({ messageId: `m${seed}`, agent, changes: true, asText: false, may: () => true });
      const { blocks, ...report } = workOn(randomFrom(seed), run.dir!, /@@\w+/.exec(turn.rules)![0], `agent${seed}`);
      turn.take(`Done.\n\n${blocks}\n`);
      expect((await turn.commit()).problem).toBeNull();
      await run.close();
      return report;
    },
    look: (set, file) => yes(() => c.service.look(set, file)),
    apply: (set, files) => yes(() => c.service.apply(set, files)),
    undo: (set) => yes(() => c.service.undo(set)),
    discard: (set) => yes(() => c.service.discard(set)),
  };
}

describe('random work of agents and the owner', () => {
  it.each(seeds(1, 25))('leaves the folder and the data as they have to be, game %i', async (seed) => {
    const game = new Game(seed);
    const c = openChanges(game.root);
    const app = serviceOf(c);
    await game.tell(async () => {
      for (let i = 0; i < 60; i += 1) await game.step(app);
    });
    // Only what the owner does in the same moment can keep the app from writing to the end.
    expect(c.warnings.filter((what) => game.done.together === 0 || !what.startsWith('changes_not_written'))).toEqual([]);
    c.db.close();
  }, 60_000);

  it.each(seeds(1001, 2))('and also when the server is killed again and again, game %i', async (seed) => {
    const game = new KillingGame(seed);
    await game.server.start();
    await game.tell(async () => {
      for (let i = 0; i < 80; i += 1) await game.step();
    });
    await game.server.end('SIGTERM');
  }, 240_000);
});
