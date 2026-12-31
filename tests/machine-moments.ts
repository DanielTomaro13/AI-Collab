import fs from 'node:fs';
import path from 'node:path';
import { Holder, type Hold, type HolderDeps, type Woken } from '../src/server/machines/holder.js';
import { tidyMachines } from '../src/server/machines/keeper.js';
import type { PlaceStates } from '../src/server/machines/places/types.js';
import type { ProjectMark } from '../src/server/machines/project/types.js';
import { MachineStates, type StatesDeps } from '../src/server/machines/states.js';
import type { ProviderId } from '../src/shared/types.js';
import { ground, setupOf, type Ground } from './machines-holding.js';
import { SIZE } from './machines-made-up.js';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const NEVER = new AbortController().signal;

/** What the part for the project is asked, and what it says about the project that is in there now. */
export interface ProjectSeen {
  mark: ProjectMark | null;
  readonly backTo: [threadId: string, mark: ProjectMark | null, madeAt: number][];
  readonly keep: [threadId: string, marks: readonly ProjectMark[]][];
}

export interface Question {
  threadId: string;
  runId?: string;
  agents?: ProviderId[];
  /** What the first answer does there. Nothing: it has no step. */
  does?: (work: string) => void;
}
export interface Asked {
  messageId: string;
  messageIds: string[];
  before: string | undefined;
  found: Woken['found'];
}

export interface Moments extends Ground {
  holder: Holder;
  states: MachineStates;
  project: ProjectSeen;
  /** Takes the place of what the place does. */
  instead: Partial<PlaceStates>;
  /** One question with all of its answers, as the app does it. */
  ask(o: Question): Promise<Asked>;
  take(threadId: string, o?: { runId?: string; signal?: AbortSignal }): Promise<Hold>;
  idOf(threadId: string): string;
  /** Where its files lie now. */
  work(threadId: string): string;
  /** So much time goes by, and what is due then happens. */
  pass(ms: number): Promise<void>;
  sleeps(): Promise<void>;
  /** A new start of the app: nobody remembers anything but the database and the disk. */
  startAgain(o?: Partial<HolderDeps>): Promise<Moments>;
  /** All that the place knows, and what the database says of it. */
  isTidy(): Promise<boolean>;
}

export interface MomentsOptions extends Partial<HolderDeps>, Pick<StatesDeps, 'saveMs'> {
  /** Everybody goes on without what keeps states. */
  isWithout?: boolean;
}

export function moments(o: MomentsOptions = {}, all: Ground = ground()): Moments {
  const { isWithout = false, saveMs, ...more } = o;
  const project: ProjectSeen = { mark: null, backTo: [], keep: [] };
  const instead: Partial<PlaceStates> = {};
  const real = all.place.states!;
  const seen = Object.fromEntries((Object.keys(real) as (keyof PlaceStates)[]).map((name) => [name, async (...args: unknown[]) => {
    if (!['list', 'bytes'].includes(name)) all.place.asked.push(name);
    const what = (instead[name] ?? real[name]) as (...args: unknown[]) => Promise<unknown>;
    return what(...args);
  }])) as unknown as PlaceStates;
  const place = Object.assign(Object.create(all.place) as typeof all.place, { states: seen });
  const states = new MachineStates({
    db: all.db, store: all.store, place, clock: all.clock, logger: all.logger, setup: () => setupOf(all), freeBytes: () => all.freeBytes(), saveMs,
    project: {
      mark: () => project.mark,
      backTo: (...args) => void project.backTo.push(args),
      keep: (...args) => void project.keep.push(args),
    },
  });
  const holder = new Holder({
    place: all.place, store: all.store, clock: all.clock, logger: all.logger, setup: () => setupOf(all),
    freeBytes: () => all.freeBytes(), changed: () => {}, wentOff: () => {}, ...(isWithout ? {} : { states }), ...more,
  });
  let runs = 0;
  const idOf = (threadId: string): string => all.store.ofThread(threadId)!.id;
  const known: Moments = {
    ...all, holder, states, project, instead, idOf,
    get free() { return all.free; },
    set free(bytes: number) { all.free = bytes; },
    take: (threadId, { runId = `run-${threadId}`, signal = NEVER } = {}) => holder.take({ threadId, runId, messageId: `m-${runId}`, agent: 'claude' }, signal),
    async ask({ threadId, runId = `run-${(runs += 1)}-${all.clock.now()}`, agents = ['claude'], does }) {
      all.clock.at += MINUTE;
      const messageIds = agents.map((_, i) => `${runId}-${i}`);
      let hold: Hold | null = null;
      let first: Woken | null = null;
      for (const [i, agent] of agents.entries()) {
        const messageId = messageIds[i]!;
        if (hold) hold.passTo({ messageId, agent });
        else hold = await holder.take({ threadId, runId, messageId, agent }, NEVER);
        const { machineId } = hold;
        const woken: Woken = await hold.wake();
        first ??= woken;
        const of = { machineId, threadId, runId, messageId, agent };
        all.store.answerBegins({ ...of, before: woken.before }, (all.clock.at += 1));
        if (does) {
          const { id } = all.store.startStep({ ...of, tool: 'workspace_run', why: '', command: 'true' }, all.clock.now());
          does(woken.folders.work);
          all.store.endStep(id, { state: 'done', exitCode: 0 }, all.clock.now());
        }
      }
      all.clock.at += MINUTE;
      await hold!.release();
      return { messageId: messageIds[0]!, messageIds, before: first!.before, found: first!.found };
    },
    work: (threadId) => all.place.folders(all.store.ofThread(threadId)!.ref!).work,
    async pass(ms) {
      all.clock.pass(ms);
      await holder.settled();
    },
    sleeps: () => known.pass(6 * MINUTE),
    async startAgain(again = {}) {
      const next = moments({ saveMs, ...again }, all);
      await tidyMachines({ place: next.place, store: next.store, setup: setupOf(all)!, logger: next.logger });
      await next.states.tidy();
      return next;
    },
    async isTidy() {
      const refs = (await all.place.list()).map(({ ref }) => ref).sort();
      const rows = all.store.list().flatMap(({ ref }) => ref ?? []).sort();
      const ids = states.list().map(({ id }) => id).sort();
      const kept = fs.existsSync(path.join(all.config.paths.machinesDir, 'states')) ? fs.readdirSync(path.join(all.config.paths.machinesDir, 'states')).sort() : [];
      return JSON.stringify([refs, ids]) === JSON.stringify([rows, kept]);
    },
  };
  return known;
}

/** Writes a file there. */
export const write = (name: string, text: string) => (work: string): void => fs.writeFileSync(path.join(work, name), text);
export const read = (work: string, name = 'note.txt'): string | null => {
  try {
    return fs.readFileSync(path.join(work, name), 'utf8');
  } catch {
    return null;
  }
};

/** A workspace that nobody has woken yet, with this in it. Quick, because no program is started for it. */
export async function asleep(at: Moments, text: string): Promise<{ threadId: string; id: string }> {
  const threadId = at.thread('The shop');
  const { id } = at.store.claim(threadId, setupOf(at)!.tag, at.clock.now());
  at.store.made(id, await at.place.make({ id, size: SIZE }), SIZE, at.clock.now());
  change(at, { threadId, id }, text);
  return { threadId, id };
}
/** The answer that wrote this in this workspace. */
export const answerOf = (id: string, text: string): string => `m-${text}-${id}`;
/** As if an answer had written this into its file. */
export function change(at: Moments, { threadId, id }: { threadId: string; id: string }, text: string): string {
  at.clock.at += MINUTE;
  const messageId = answerOf(id, text);
  const of = { machineId: id, threadId, runId: `run-${messageId}`, messageId, agent: 'claude' as const };
  at.store.answerBegins({ ...of, before: at.states.now(id)!.same ?? undefined }, at.clock.now());
  at.store.startStep({ ...of, tool: 'workspace_run', why: '', command: 'true' }, at.clock.now());
  write('note.txt', text)(at.work(threadId));
  return messageId;
}
export const save = (at: Moments, id: string): Promise<string> => at.holder.inRow(() => at.states.save(id, NEVER));
