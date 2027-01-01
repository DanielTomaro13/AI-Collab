import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../../shared/errors.js';
import { isClosedOff, MACHINE_LIMITS, macFullWords, whyClosed, type GoBack, type MachineSize, type MachineState } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { Clock } from '../clock.js';
import type { Logger } from '../logger.js';
import { MachineEnded, notThere, WithoutMachine } from './ended.js';
import { MachineLine, type LineOptions } from './line.js';
import { PlaceTrouble, type MachineFolders, type Place } from './places/types.js';
import type { SetupRecord } from './setup.js';
import { EMPTY, notBack, otherName, type MachineStates } from './states.js';
import type { MachineStore } from './store.js';

/**
 * Nobody else switches a machine on or off or opens a line to it. One is awake at a time, and one run at a time uses it. What
 * takes longer stands in one row, so that nothing is switched on while something else is still being switched off.
 */

/** Stands in the place of a run while the app itself looks what has changed in a project. */
export const LOOKING = 'look';

/** For whom a machine is held: a run, and which of its answers is being written now. */
export interface Holding {
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
}

/** How a machine was found. `lost`: this conversation has worked in one, but that is gone with everything in it. Like `new`, it is an empty one now. */
export type Found = 'awake' | 'asleep' | 'new' | 'lost';
export interface Woken {
  line: MachineLine;
  folders: MachineFolders;
  found: Found;
  /**
   * How it was right before the question of this run, and the same for all of its answers: a state, `empty`, or why nobody can
   * say. Missing: nobody kept anything here, or the owner woke it.
   */
  before?: string;
}

export interface Hold {
  readonly machineId: string;
  /** Aborted with a `MachineEnded` when the machine is taken away or ends by itself. From then on nothing brings it back for this run. */
  readonly signal: AbortSignal;
  /** The next answer of the same run goes on with it. */
  passTo(next: Pick<Holding, 'messageId' | 'agent'>): void;
  /** What the AI does there now, in its own words. Whoever looks sees it: the step itself is told already. */
  doing(why: string): void;
  wake(): Promise<Woken>;
  /** Counts what has left it until now, so that it stands beside the right answer. */
  count(): Promise<void>;
  /** Everything it started ends. It stays awake for a while. After a stop it goes off at once. */
  release(o?: { isStopped?: boolean }): Promise<void>;
}

export interface InUse extends Holding {
  machineId: string;
  since: number;
  why: string;
}
export interface InRow extends Holding {
  machineId: string;
  since: number;
}

export interface HolderDeps {
  place: Place;
  store: MachineStore;
  clock: Clock;
  logger: Logger;
  setup(): SetupRecord | null;
  /** On the disk of the Mac. */
  freeBytes(): Promise<number>;
  /** Words for the owner when none may start now, because something on the Mac has to be looked at first. */
  mayWake?(): Promise<string | null>;
  /** How it stands with the machines of these conversations is not the same any more. */
  changed(threadIds: string[]): void;
  /** It is off. What it had begun has ended. */
  wentOff(machineId: string): void;
  lineOptions?: LineOptions;
  /** Keeps how a workspace was before a question, and brings that back. Missing: nothing is kept, and nobody can go back. */
  states?: MachineStates;
}

interface Using extends InUse {
  stop: AbortController;
  /** `Woken.before`, once it is known. */
  before?: string;
}
/** Something that takes long and changes nothing until its end, so it can be ended at any time. */
interface Ending {
  id: string;
  stop: AbortController;
}
interface Waiting extends InRow {
  give(hold: Hold): void;
  end(why: Error): void;
}
interface Awake {
  id: string;
  ref: string;
  line: MachineLine | null;
  since: number;
  /** Null while a run uses it. */
  idleSince: number | null;
  /** By the counter outside, which begins again each time. */
  sent: number;
  /** Files that the owner is saving out of it, each until that is over. */
  saves: Set<Promise<void>>;
  /** The app switches it off just now, so nobody has to look why it does not answer. */
  goesOff?: true;
}

/** The last chance of what was written to reach the disk. A machine that hangs does not get more. */
const SYNC_MS = 1_000;
/** What runs gets so long to end by itself after an answer. */
const JOBS_END_MS = 10_000;
/** So long a question waits for a file that the owner is saving out of the workspace. */
const SAVE_MS = 20_000;
/** For a look from outside. */
const LOOK_MS = 5_000;
const GB = 1024 ** 3;
const LEAST_DISK_GB = 5;

const within = <T>(ms: number, what: Promise<T>): Promise<T | undefined> => {
  const limit = new AbortController();
  return Promise.race([what, sleep(ms, undefined, { ref: false, signal: limit.signal }).catch(() => undefined)]).finally(() => limit.abort());
};

/** Those that are there may go on, so not all of it is taken. */
const TOO_LITTLE_LEFT = `Your workspaces take up nearly all of the ${MACHINE_LIMITS.allBytes / GB} GB they may. Delete one that you do not need any more.`;

/** A disk never promises more than there is room for on the Mac and in what all of them may take. */
export function sizeFor(most: MachineSize, freeBytes: number, othersBytes: number): MachineSize {
  const { allBytes, leastFreeBytes } = MACHINE_LIMITS;
  const forAll = Math.floor((allBytes - othersBytes) / GB);
  const onMac = Math.floor((freeBytes - leastFreeBytes) / GB);
  const diskGb = Math.min(most.diskGb, forAll, onMac);
  if (diskGb >= LEAST_DISK_GB) return { ...most, diskGb };
  if (forAll < onMac) throw new MachineEnded('all_full', TOO_LITTLE_LEFT);
  throw new MachineEnded('mac_full', `Your Mac has too little free space for a new workspace. It needs ${leastFreeBytes / GB + LEAST_DISK_GB} GB.`);
}

export class Holder {
  private user: Using | null = null;
  private readonly row: Waiting[] = [];
  private awake: Awake | null = null;
  /** The id of the one that is being switched on. */
  private waking: string | null = null;
  /** The program of a line that has not answered yet. */
  private opening: ChildProcess | null = null;
  /** Ends the wait for the look at the network, or for a file that is being saved, while one is awake. */
  private giveUpLook: (() => void) | null = null;
  /** Wakes by the owner, which a stop ends as well. */
  private readonly byOwner = new Map<AbortController, string>();
  /** By reference: they were switched off and are still on. */
  private readonly away = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private looking: Promise<void> | null = null;
  /** `isWaitedFor`: by a question. Otherwise a question about another one does not wait for it either. */
  private saving: (Ending & { isWaitedFor: boolean }) | null = null;
  private readonly goingBack = new Set<Ending & { to: string; done: Promise<{ at: number }> }>();
  private stopLooking: (() => void) | null = null;
  private isOver = false;

  constructor(private readonly deps: HolderDeps) {}

  // Who has it

  using(): InUse | null {
    if (!this.user) return null;
    const { stop: _stop, ...using } = this.user;
    return using;
  }

  /** In the order in which they get it. */
  waits(): InRow[] {
    return this.row.map(({ give: _give, end: _end, ...waiting }) => waiting);
  }

  stateOf(machineId: string): MachineState {
    if ([...this.away.values()].includes(machineId)) return 'away';
    if (this.waking === machineId) return 'waking';
    if (this.awake?.id !== machineId) return 'asleep';
    return this.user?.machineId === machineId ? 'working' : 'awake';
  }

  /** The machine of a conversation, for all answers of a run. Whoever comes while another run has one waits. */
  take(who: Holding, signal: AbortSignal): Promise<Hold> {
    const { store, clock, setup } = this.deps;
    const known = setup();
    if (this.isOver) return Promise.reject(new MachineEnded('app'));
    if (!known) return Promise.reject(new MachineEnded('closed'));
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    const machineId = store.claim(who.threadId, known.tag, clock.now()).id;
    if (!this.user && this.row.length === 0) return Promise.resolve(this.give({ ...who, machineId }));
    return new Promise<Hold>((resolve, reject) => {
      const giveUp = (): void => waiting.end(signal.reason as Error);
      const over = (): void => {
        signal.removeEventListener('abort', giveUp);
        const at = this.row.indexOf(waiting);
        if (at >= 0) this.row.splice(at, 1);
        this.changed(who.threadId);
      };
      const waiting: Waiting = {
        ...who, machineId, since: clock.now(),
        give: (hold) => (over(), resolve(hold)),
        end: (why) => (over(), reject(why)),
      };
      signal.addEventListener('abort', giveUp, { once: true });
      this.row.push(waiting);
      this.changed(who.threadId);
    });
  }

  /** The owner does not want to wait for it. False: this run does not wait. */
  goOnWithout(runId: string): boolean {
    const waiting = this.row.find((one) => one.runId === runId);
    waiting?.end(new WithoutMachine());
    return waiting !== undefined;
  }

  /** These do not wait any more. */
  endWaits(isMeant: (one: InRow) => boolean, why: Error): void {
    for (const waiting of this.row.filter(isMeant)) waiting.end(why);
  }

  private give(who: Holding & { machineId: string }): Hold {
    const { store, clock } = this.deps;
    const using: Using = { ...who, since: clock.now(), why: '', stop: new AbortController() };
    this.user = using;
    this.endSavingFor(who.machineId);
    store.used(who.machineId, clock.now());
    this.changed(who.threadId);
    const check = (): void => {
      if (using.stop.signal.aborted) throw using.stop.signal.reason as Error;
      if (this.user !== using) throw new MachineEnded('stopped');
    };
    return {
      machineId: who.machineId,
      signal: using.stop.signal,
      passTo: ({ messageId, agent }) => {
        Object.assign(using, { messageId, agent, since: clock.now(), why: '' });
        this.changed(using.threadId);
      },
      doing: (why) => {
        using.why = why;
      },
      wake: () => this.inRow(() => this.wake(who.machineId, check, using)),
      count: async () => {
        if (this.user === using && this.awake?.id === who.machineId) await this.measure(this.awake);
      },
      release: ({ isStopped = false } = {}) => this.release(using, isStopped),
    };
  }

  private async release(using: Using, isStopped: boolean): Promise<void> {
    if (this.user !== using) return;
    const at = this.awake?.id === using.machineId ? this.awake : null;
    if (at) {
      let mayStay = !isStopped && at.line !== null && !at.line.ended;
      if (mayStay) mayStay = (await within(JOBS_END_MS, at.line!.stopAll().catch(() => undefined))) === 0;
      // Without groups a program can hide from the helper, so only the end of the machine ends everything.
      if (this.deps.place.kind === 'vm' && at.line?.way !== 'groups') mayStay = false;
      if (this.user !== using) return;
      if (!mayStay) return this.stop(using.machineId, new MachineEnded('stopped'), using);
      at.idleSince = this.deps.clock.now();
    }
    // Nobody waits for the answer any more, so nobody waits for this.
    if (this.saving?.isWaitedFor && this.saving.id === using.machineId) this.saving.stop.abort(new MachineEnded('stopped'));
    this.leave(using);
    this.next();
  }

  private leave(using: Using): void {
    this.user = null;
    if (this.deps.store.get(using.machineId)) this.deps.store.used(using.machineId, this.deps.clock.now());
    this.changed(using.threadId);
  }

  private next(): void {
    if (this.user || this.isOver) return;
    const first = this.row[0];
    if (first) first.give(this.give({ threadId: first.threadId, runId: first.runId, messageId: first.messageId, agent: first.agent, machineId: first.machineId }));
  }

  // On and off

  /** One after the other. What fails does not hold up the next. */
  inRow<T>(what: () => Promise<T>): Promise<T> {
    const done = this.chain.then(what);
    this.chain = done.catch(() => undefined);
    return done;
  }

  /** While nothing is awake, and nothing wakes before it is through. */
  alone<T>(what: () => Promise<T>): Promise<T> {
    this.endSavingFor(null);
    return this.inRow(async () => {
      await this.off();
      return what();
    });
  }

  /** The owner wants to look at the files. */
  async wakeByOwner(machineId: string): Promise<void> {
    const stop = new AbortController();
    this.byOwner.set(stop, machineId);
    this.endSavingFor(machineId);
    try {
      await this.inRow(async () => {
        await this.wake(machineId, () => {
          if (stop.signal.aborted) throw stop.signal.reason as Error;
          // Somebody has begun to work in another one meanwhile.
          if (this.user && this.user.machineId !== machineId) throw notBack('other', 'machine_in_use');
        });
        const at = this.awake!;
        if (!this.user) at.idleSince = this.deps.clock.now();
      });
    } finally {
      this.byOwner.delete(stop);
    }
  }

  /** For a look at the files of one that is awake. Null: it is not. */
  lineOf(machineId: string): { line: MachineLine; folders: MachineFolders } | null {
    const at = this.awake;
    if (at?.id !== machineId || !at.line || at.line.ended) return null;
    if (at.idleSince !== null) at.idleSince = this.deps.clock.now();
    return { line: at.line, folders: this.deps.place.folders(at.ref) };
  }

  /** Whether this is still the line to one that is awake. False: the app has switched it off, or does so just now. */
  isCurrent = (line: MachineLine): boolean => this.awake?.line === line && !this.awake.goesOff;

  /** The owner begins to save a file out of the one that is awake. Whoever calls this says when it is over. */
  beginSave(): () => void {
    const saves = this.awake?.saves;
    let over = (): void => {};
    const save = new Promise<void>((resolve) => {
      over = resolve;
    });
    saves?.add(save);
    return () => {
      saves?.delete(save);
      over();
    };
  }

  /** `check` throws when nobody wants it any more. It is asked again after everything that takes a while. `using`: for a question. */
  private async wake(id: string, check: () => void, using?: Using): Promise<Woken> {
    const { place, store, clock, logger, setup: readSetup } = this.deps;
    const told = (woken: Woken): Woken => (using?.before === undefined ? woken : { ...woken, before: using.before });
    // Nobody would be there to switch it off again.
    if (this.isOver) throw new MachineEnded('app');
    check();
    const old = this.awake;
    const isStillGood = (): boolean =>
      this.awake === old && old?.id === id && old.line?.ended === null && clock.now() - old.since < MACHINE_LIMITS.startAgainMs;
    // This Mac may be in another network since it was switched on. If it must not go on there, it goes off, and is told why below.
    if (isStillGood()) {
      const mayStay = (await this.mayStay()) && !(await this.hasToGoOffFirst(id, using));
      check();
      if (mayStay && isStillGood()) {
        old!.idleSince = null;
        return told({ line: old!.line!, folders: place.folders(old!.ref), found: 'awake' });
      }
    }
    this.waking = id;
    const thread = this.threadOf(id);
    this.changed(thread);
    try {
      await this.off();
      const setup = readSetup();
      const record = store.get(id);
      if (!setup) throw new MachineEnded('stopped');
      if (!record) throw notThere();
      if (!setup.isOn) throw new MachineEnded('taken');
      const free = await this.assertMayStart();
      check();
      const { ref, found } = await this.findOrMake(record.id, setup, free);
      check();
      if (using) {
        await this.keepBefore(id, using);
        check();
      }
      const at: Awake = { id, ref, line: null, since: clock.now(), idleSince: null, sent: 0, saves: new Set() };
      this.awake = at;
      // Also when nobody could say before whether it was off: from here on it is on because somebody wants it.
      this.away.delete(ref);
      this.look();
      await place.wake(ref);
      check();
      // On the Mac somebody may have switched all of them off meanwhile, and saw none that was on.
      if (!readSetup()?.isOn) throw new MachineEnded('taken');
      this.opening = place.line(ref);
      const line = (at.line = await MachineLine.open(this.opening, place.folders(ref), this.deps.lineOptions));
      check();
      store.used(id, clock.now());
      return told({ line, folders: place.folders(ref), found });
    } catch (error) {
      await this.off();
      // Why nobody wants it any more says more than what came of that.
      check();
      if (error instanceof MachineEnded) throw error;
      if (!store.get(id)) throw notThere();
      logger.warn('workspace_not_awake', { machine: id, error: String(error), cause: error instanceof PlaceTrouble ? String(error.cause) : undefined });
      // The place knows what stands in the way, and says it to the owner.
      if (error instanceof PlaceTrouble) throw new MachineEnded('closed', error.message);
      throw new MachineEnded('away');
    } finally {
      this.opening = null;
      this.waking = null;
      this.changed(thread);
    }
  }

  /** The gates before every start, also before one that only goes back. Gives how much is free on the Mac. */
  private async assertMayStart({ isForState = false } = {}): Promise<number> {
    let free = await this.deps.freeBytes();
    if (free < MACHINE_LIMITS.leastFreeBytes && this.deps.states) {
      await this.deps.states.makeRoom({ free: MACHINE_LIMITS.leastFreeBytes, isForState });
      free = await this.deps.freeBytes();
    }
    if (free < MACHINE_LIMITS.leastFreeBytes) throw new MachineEnded('mac_full', macFullWords(free));
    const words = await this.deps.mayWake?.();
    if (words) throw new MachineEnded('closed', words);
    // What was open from inside when somebody last looked would be open now. That may have been a moment ago.
    if (!this.isClosedOff()) throw new MachineEnded('closed');
    return free;
  }

  // How it was before a question

  /** Whether one that is awake goes off now, so that it can be kept as it is. If that cannot work, it stays on. */
  private async hasToGoOffFirst(id: string, using: Using | undefined): Promise<boolean> {
    const { states } = this.deps;
    if (!states || !using || using.before !== undefined) return false;
    using.before = states.now(id)?.same ?? (await states.whyNot(id).catch(() => null)) ?? undefined;
    if (using.before === undefined) await this.savesEnd();
    return using.before === undefined;
  }

  /** A file that is being saved would be cut off in the middle. A stop does not wait for it. */
  private async savesEnd(): Promise<void> {
    const { saves = new Set() } = this.awake ?? {};
    if (saves.size === 0) return;
    const givenUp = new Promise<void>((resolve) => {
      this.giveUpLook = resolve;
    });
    await Promise.race([within(SAVE_MS, Promise.all(saves)), givenUp]);
    this.giveUpLook = null;
  }

  /** Before the first answer of a question, while it is off. When something was done since it was last kept, it is kept now. */
  private async keepBefore(id: string, using: Using): Promise<void> {
    const { states } = this.deps;
    if (!states || using.before !== undefined) return;
    using.before = states.now(id)?.same ?? (await this.save(id, true));
  }

  /** Whoever ends it gives the reason, and nothing has changed then. */
  private async save(id: string, isWaitedFor: boolean): Promise<string> {
    const saving = { id, stop: new AbortController(), isWaitedFor };
    this.saving = saving;
    try {
      return await this.deps.states!.save(id, saving.stop.signal);
    } finally {
      this.saving = null;
    }
  }

  /** It fell asleep. The next question finds it kept already. */
  private async keepAsleep(id: string): Promise<void> {
    const { states, setup, logger } = this.deps;
    const now = states?.now(id);
    if (!states || !now || now.ref === null || this.away.has(now.ref) || !setup()?.isOn) return;
    try {
      if (now.same === null) await this.save(id, false);
      await states.clean();
    } catch (error) {
      logger.info('workspace_not_kept', { machine: id, why: String(error) });
    }
  }

  /** Somebody waits for another one now, or for all of them to be off. */
  private endSavingFor(machineId: string | null): void {
    const { saving } = this;
    if (saving && !saving.isWaitedFor && saving.id !== machineId) saving.stop.abort(new MachineEnded('stopped'));
  }

  // Going back

  /**
   * The workspace is made like it was before a question, or before the owner went back. How it is now is kept before, so that this
   * can be undone. A new machine takes the place of the old one only when all is well, so until then nothing has changed. `at`:
   * from when it is now. Two equal taps are one.
   */
  async goBack(id: string, to: GoBack): Promise<{ at: number }> {
    const wish = 'undo' in to ? 'undo' : to.to;
    const same = [...this.goingBack].find((one) => one.id === id && one.to === wish);
    if (same) return same.done;
    this.assertNobodyAnswers(id);
    this.endSavingFor(id);
    const stop = new AbortController();
    const done = this.inRow(async () => {
      try {
        return await this.goBackNow(id, to, stop.signal);
      } catch (error) {
        // Why it was ended says more than what came of that.
        stop.signal.throwIfAborted();
        if (error instanceof AppError) throw error;
        this.deps.logger.warn('workspace_not_back', { machine: id, error: String(error), cause: error instanceof PlaceTrouble ? String(error.cause) : undefined });
        throw notBack('failed');
      } finally {
        this.goingBack.delete(going);
      }
    });
    const going = { id, to: wish, stop, done };
    this.goingBack.add(going);
    return done;
  }

  private assertNobodyAnswers(id: string): void {
    const user = this.user ?? this.row[0];
    if (user) throw notBack(user.machineId !== id ? 'other' : user.runId === LOOKING ? 'looks' : 'answers', 'machine_in_use');
  }

  private async goBackNow(id: string, to: GoBack, signal: AbortSignal): Promise<{ at: number }> {
    const { store, setup: readSetup, states } = this.deps;
    // A question may have come while this stood in the row.
    this.assertNobodyAnswers(id);
    if (this.isOver) throw new MachineEnded('app');
    const setup = readSetup();
    const threadId = store.get(id)?.threadId;
    if (!states) throw notBack('failed');
    if (!setup || !threadId) throw notBack('gone');
    if (!setup.isOn) throw new MachineEnded('taken');
    if (store.switchOf(threadId)?.isOn !== true) throw notBack('off');
    const { state: target, at } = states.target(id, to);
    if (states.now(id)?.same === target) return { at };
    const keep = [target];
    const hasNoRoom = async (): Promise<boolean> => target !== EMPTY
      && (await states.makeRoom({ free: MACHINE_LIMITS.leastFreeBytes + states.get(target)!.bytes, keep, isForState: true })) !== null;
    await this.assertMayStart({ isForState: true });
    if (target !== EMPTY) await states.look(target);
    // Before how it is now is kept, because older ones can go for that.
    if (await hasNoRoom()) throw notBack('noRoom');
    signal.throwIfAborted();

    await this.off();
    const { ref } = await this.onlyOne(id, setup);
    if ([...this.away.values()].includes(id)) throw notBack('failed');
    signal.throwIfAborted();
    const now = ref === null ? EMPTY : (states.now(id)?.same ?? (await states.save(id, signal, { keep, isAsked: true })));
    if (now === 'no_room') throw notBack('noRoom');
    if (now === 'too_large') throw notBack('tooLarge');
    if (now === 'failed') throw notBack('failed');
    keep.push(now);
    try {
      let fresh: string | null = null;
      if (target !== EMPTY) {
        if (await hasNoRoom()) throw notBack('noRoom');
        signal.throwIfAborted();
        fresh = await states.back(target, signal);
        signal.throwIfAborted();
      }
      if (!readSetup()?.isOn) throw new MachineEnded('taken');
      if (!states.went(id, { from: ref, ref: fresh, to: target, now })) throw notBack('failed');
    } finally {
      // Now the row says which one counts: the old one or the new one. The other one goes.
      await this.removeOthers(id);
      // Only now, because what Undo needs stays beside the newest few. After an error the owner may tap once more.
      await states.trim(id, states.now(id)?.same === target ? [] : [target]);
      this.changed(threadId);
    }
    return { at };
  }

  /** Whatever holds this id and is not the one of its row. What does not go now goes at the next start. */
  private async removeOthers(id: string): Promise<void> {
    const { place, store, logger } = this.deps;
    const known = store.get(id)?.ref ?? null;
    try {
      for (const { ref } of await place.list()) {
        if (!ref.includes(id) || ref === known) continue;
        await place.remove(ref);
        this.away.delete(ref);
      }
    } catch (error) {
      logger.warn('workspace_not_deleted', { machine: id, error: String(error) });
    }
  }

  /** A pretend one has no wall at all. */
  private isClosedOff(): boolean {
    return this.deps.place.kind === 'pretend' || isClosedOff(this.deps.setup()?.wall ?? null);
  }

  /** Whether the one that is awake may be used for another question. In a new network the look takes a while, and a stop does not wait for it. */
  private async mayStay(): Promise<boolean> {
    const givenUp = new Promise<string>((resolve) => {
      this.giveUpLook = () => resolve('It was stopped.');
    });
    try {
      const words = await Promise.race([this.deps.mayWake?.(), givenUp]);
      return !words && this.isClosedOff() && this.deps.setup()?.isOn === true;
    } catch {
      return false;
    } finally {
      this.giveUpLook = null;
    }
  }

  /**
   * Whatever is on of this set-up goes off, and of this conversation there is at most one afterwards. Null: there is none, or none
   * any more.
   */
  private async onlyOne(id: string, setup: SetupRecord): Promise<{ ref: string | null; wasLost: boolean }> {
    const { place, store, states } = this.deps;
    const there = (await place.list()).filter(({ ref }) => ref.includes(setup.tag));
    for (const { ref, isOn } of there) {
      if (isOn) await place.off(ref);
      else this.away.delete(ref);
    }
    const refs = there.map(({ ref }) => ref);
    let known = store.get(id)?.ref ?? null;
    const other = states ? otherName({ id, ref: known }, refs) : null;
    if (other !== null) store.moved(id, (known = other));
    const isThere = known !== null && refs.includes(known);
    if (known !== null && !isThere) store.unmade(id);
    // One that the app did not live to write down, or did not live to delete.
    if (!isThere || states) for (const ref of refs) if (ref.includes(id) && ref !== known) await place.remove(ref);
    return { ref: isThere ? known : null, wasLost: known !== null && !isThere };
  }

  private async findOrMake(id: string, setup: SetupRecord, free: number): Promise<{ ref: string; found: Found }> {
    const { place, store, clock, states } = this.deps;
    const { ref: known, wasLost } = await this.onlyOne(id, setup);
    const all = store.list();
    const { bytes = 0, threadId = null } = all.find((one) => one.id === id) ?? {};
    // States are not counted here, because they go before work does.
    const others = all.reduce((sum, one) => sum + one.bytes, -bytes);
    await states?.makeRoom({});
    if (known !== null) {
      if (others + bytes > MACHINE_LIMITS.allBytes) throw new MachineEnded('all_full');
      return { ref: known, found: 'asleep' };
    }
    const size = await this.sizeOfNew(setup.size, free, others);
    // Somebody may have deleted it on the Mac since. Nobody would know of a new one, or could delete it.
    if (!store.get(id)) throw notThere();
    const ref = await place.make({ id, size });
    if (!store.get(id)) {
      await place.remove(ref);
      throw notThere();
    }
    store.made(id, ref, size, clock.now());
    const wasUsed = threadId !== null && store.wasUsedIn(threadId);
    return { ref, found: wasLost || wasUsed ? 'lost' : 'new' };
  }

  private async sizeOfNew(most: MachineSize, free: number, others: number): Promise<MachineSize> {
    const { states, freeBytes } = this.deps;
    try {
      return sizeFor(most, free, others);
    } catch (error) {
      if (!states || (await states.makeRoom({ free: MACHINE_LIMITS.leastFreeBytes + LEAST_DISK_GB * GB }))) throw error;
      return sizeFor(most, await freeBytes(), others);
    }
  }

  /** From outside. Only after a look that says so it counts as off. */
  private async off(): Promise<void> {
    const at = this.awake;
    if (!at) return;
    const { line } = at;
    at.goesOff = true;
    await within(SYNC_MS, Promise.allSettled([line && !line.ended ? line.sync() : null, this.measure(at)]));
    await this.offFor(at.ref, at.id);
    void line?.close();
    this.awake = null;
    this.deps.wentOff(at.id);
    this.changed(this.threadOf(at.id));
  }

  private async offFor(ref: string, id: string): Promise<void> {
    const { place, logger } = this.deps;
    let isOn = true;
    try {
      await place.off(ref);
      isOn = (await place.list()).some((one) => one.ref === ref && one.isOn);
    } catch (error) {
      logger.warn('workspace_not_off', { machine: id, error: String(error) });
    }
    if (isOn) this.away.set(ref, id);
    else if (this.away.delete(ref)) this.changed(this.threadOf(id));
    this.look();
  }

  /** Why one does not answer any more. What somebody has done on the Mac, past this app, says more than that it is gone. */
  private whyGone(machineId: string | null): MachineEnded {
    if (machineId !== null && !this.deps.store.get(machineId)) return notThere();
    const setup = this.deps.setup();
    if (setup && !setup.isOn) return new MachineEnded('taken');
    const words = setup && !this.isClosedOff() ? whyClosed(setup.wall) : null;
    return words ? new MachineEnded('closed', words) : new MachineEnded('away');
  }

  /**
   * Switches it off, whoever uses it. Null: every one, and nobody waits any more. Whoever used it gets `why`. Resolves when it
   * is off.
   */
  async stop(machineId: string | null, why = new MachineEnded('stopped'), quietly?: Using): Promise<void> {
    const isMeant = (id: string): boolean => machineId === null || machineId === id;
    if (why.why === 'away') why = this.whyGone(machineId);
    if (!quietly) this.endWaits((one) => isMeant(one.machineId), why);
    for (const [stop, id] of this.byOwner) if (isMeant(id)) stop.abort(why);
    for (const long of [this.saving, ...this.goingBack]) if (long && isMeant(long.id)) long.stop.abort(why);
    const { user } = this;
    if (user && isMeant(user.machineId)) {
      this.leave(user);
      if (user !== quietly) user.stop.abort(why);
    }
    // It may never answer, and nothing else is switched off before this one is through.
    if (this.awake && isMeant(this.awake.id)) {
      this.opening?.kill('SIGKILL');
      this.giveUpLook?.();
    }
    const off = this.inRow(async () => {
      if (this.awake && isMeant(this.awake.id)) await this.off();
    });
    this.next();
    await off;
  }

  /** With everything in it. `isFresh`: the conversation keeps its place and gets an empty one with its next question. */
  async remove(machineId: string, o: { isFresh?: boolean } = {}): Promise<void> {
    const { place, store, states } = this.deps;
    const stopped = this.stop(machineId, notThere());
    await this.inRow(async () => {
      const record = store.get(machineId);
      if (!record) return;
      await states?.dropAll(machineId);
      // One that going back has left. The page on the Mac may have ended the app in the middle of it.
      for (const { ref } of states ? await place.list() : []) if (ref.includes(machineId) && ref !== record.ref) await place.remove(ref);
      if (record.ref !== null && (await place.list()).some(({ ref }) => ref === record.ref)) await place.remove(record.ref);
      if (record.ref !== null) this.away.delete(record.ref);
      if (o.isFresh) store.unmade(machineId);
      else store.forget(machineId);
      this.changed(record.threadId);
    });
    await stopped;
  }

  /** The app ends. Nothing is switched on after this. */
  async end(): Promise<void> {
    this.isOver = true;
    await this.stop(null, new MachineEnded('app'));
    this.stopLooking?.();
    this.stopLooking = null;
  }

  // The look every few seconds

  /** Runs only while something is awake. */
  private look(): void {
    const isNeeded = this.awake !== null || this.away.size > 0;
    if (isNeeded && !this.isOver) {
      this.stopLooking ??= this.deps.clock.every(MACHINE_LIMITS.lookAtSpaceMs, () => {
        this.looking ??= this.lookNow().catch((error: unknown) => {
          this.deps.logger.warn('workspace_look_failed', { error: String(error) });
        }).finally(() => (this.looking = null));
      });
    }
  }

  private async lookNow(): Promise<void> {
    const { store, clock, states } = this.deps;
    for (const [ref, id] of this.away) await this.inRow(() => (this.away.has(ref) ? this.offFor(ref, id) : Promise.resolve()));
    const at = this.awake;
    if (!at) {
      if (this.away.size > 0) return;
      this.stopLooking?.();
      this.stopLooking = null;
      return;
    }
    if (at.goesOff) return;
    if (at.line?.ended) return this.stop(at.id, new MachineEnded('away'));
    if (!this.deps.setup()?.isOn) return this.stop(at.id, new MachineEnded('taken'));
    let free = await this.deps.freeBytes();
    if (free < MACHINE_LIMITS.leastFreeBytes && states) {
      await this.inRow(() => states.makeRoom({ free: MACHINE_LIMITS.leastFreeBytes }));
      free = await this.deps.freeBytes();
      if (this.awake !== at) return;
    }
    if (free < MACHINE_LIMITS.leastFreeBytes) return this.stop(at.id, new MachineEnded('mac_full', macFullWords(free)));
    await this.measure(at);
    if (this.awake !== at) return;
    const taken = store.list().reduce((sum, { bytes }) => sum + bytes, 0);
    if (states && taken + states.bytes() > MACHINE_LIMITS.allBytes) await this.inRow(() => states.makeRoom({}));
    if (taken > MACHINE_LIMITS.allBytes) return this.stop(at.id, new MachineEnded('all_full'));
    const isUnused = (): boolean => at.idleSince !== null && clock.now() - at.idleSince >= MACHINE_LIMITS.sleepAfterMs;
    if (!isUnused()) return;
    await this.inRow(async () => {
      if (this.awake !== at || !isUnused()) return;
      await this.off();
      await this.keepAsleep(at.id);
    });
  }

  private async measure(at: Awake): Promise<void> {
    const { place, store } = this.deps;
    const look = async (asked: Promise<number | null>, keep: (found: number) => void): Promise<void> => {
      const found = await within(LOOK_MS, asked.catch(() => null));
      if (typeof found === 'number' && this.awake === at) keep(found);
    };
    // Each for itself: a disk with very many files takes long to count, and what was sent is still known.
    await Promise.all([
      look(place.bytes(at.ref), (bytes) => store.measured(at.id, bytes)),
      look(place.sent(at.ref), (sent) => {
        const more = Math.max(0, sent - at.sent);
        at.sent += more;
        store.sent(at.id, more, this.user?.machineId === at.id ? this.user.messageId : null);
      }),
    ]);
  }

  /** For tests: whatever was begun is through. */
  async settled(): Promise<void> {
    for (let last: unknown = null; last !== this.chain || this.looking; ) {
      last = this.chain;
      await Promise.all([this.chain, this.looking]);
    }
  }

  /** Also to everybody who waits, because they are told who is in front of them. */
  private changed(threadId: string | null): void {
    this.deps.changed([...new Set([...(threadId === null ? [] : [threadId]), ...this.row.map((one) => one.threadId)])]);
  }

  private threadOf(machineId: string): string | null {
    return this.deps.store.get(machineId)?.threadId ?? null;
  }
}
