import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { isClosedOff, MACHINE_LIMITS, macFullWords, whyClosed, type MachineSize, type MachineState } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { Clock } from '../clock.js';
import type { Logger } from '../logger.js';
import { MachineEnded, WithoutMachine } from './ended.js';
import { MachineLine, type LineOptions } from './line.js';
import { PlaceTrouble, type MachineFolders, type Place } from './places/types.js';
import type { SetupRecord } from './setup.js';
import type { MachineStore } from './store.js';

/**
 * Nobody else switches a machine on or off or opens a line to it. One is awake at a time, and one run at a time uses it. What
 * takes longer stands in one row, so that nothing is switched on while something else is still being switched off.
 */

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
}

interface Using extends InUse {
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
}

/** The last chance of what was written to reach the disk. A machine that hangs does not get more. */
const SYNC_MS = 1_000;
/** What runs gets so long to end by itself after an answer. */
const JOBS_END_MS = 10_000;
/** For a look from outside. */
const LOOK_MS = 5_000;
const GB = 1024 ** 3;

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
  if (diskGb >= 5) return { ...most, diskGb };
  if (forAll < onMac) throw new MachineEnded('all_full', TOO_LITTLE_LEFT);
  throw new MachineEnded('mac_full', `Your Mac has too little free space for a new workspace. It needs ${(leastFreeBytes / GB) + 5} GB.`);
}

export class Holder {
  private user: Using | null = null;
  private readonly row: Waiting[] = [];
  private awake: Awake | null = null;
  /** The id of the one that is being switched on. */
  private waking: string | null = null;
  /** The program of a line that has not answered yet. */
  private opening: ChildProcess | null = null;
  /** Ends the wait for the look at the network while one is awake. */
  private giveUpLook: (() => void) | null = null;
  /** Wakes by the owner, which a stop ends as well. */
  private readonly byOwner = new Map<AbortController, string>();
  /** By reference: they were switched off and are still on. */
  private readonly away = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private looking: Promise<void> | null = null;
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
      wake: () => this.inRow(() => this.wake(who.machineId, check)),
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
    return this.inRow(async () => {
      await this.off();
      return what();
    });
  }

  /** The owner wants to look at the files. */
  async wakeByOwner(machineId: string): Promise<void> {
    const stop = new AbortController();
    this.byOwner.set(stop, machineId);
    try {
      await this.inRow(async () => {
        await this.wake(machineId, () => {
          if (stop.signal.aborted) throw stop.signal.reason as Error;
          // Somebody has begun to work in another one meanwhile.
          if (this.user && this.user.machineId !== machineId) throw new MachineEnded('stopped');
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

  /** `check` throws when nobody wants it any more. It is asked again after everything that takes a while. */
  private async wake(id: string, check: () => void): Promise<Woken> {
    const { place, store, clock, logger, setup: readSetup } = this.deps;
    // Nobody would be there to switch it off again.
    if (this.isOver) throw new MachineEnded('app');
    check();
    const old = this.awake;
    const isStillGood = (): boolean =>
      this.awake === old && old?.id === id && old.line?.ended === null && clock.now() - old.since < MACHINE_LIMITS.startAgainMs;
    // This Mac may be in another network since it was switched on. If it must not go on there, it goes off, and is told why below.
    if (isStillGood()) {
      const mayStay = await this.mayStay();
      check();
      if (mayStay && isStillGood()) {
        old!.idleSince = null;
        return { line: old!.line!, folders: place.folders(old!.ref), found: 'awake' };
      }
    }
    this.waking = id;
    const thread = this.threadOf(id);
    this.changed(thread);
    try {
      await this.off();
      const setup = readSetup();
      const record = store.get(id);
      if (!setup || !record) throw new MachineEnded('stopped');
      if (!setup.isOn) throw new MachineEnded('taken');
      const free = await this.deps.freeBytes();
      if (free < MACHINE_LIMITS.leastFreeBytes) throw new MachineEnded('mac_full', macFullWords(free));
      const words = await this.deps.mayWake?.();
      if (words) throw new MachineEnded('closed', words);
      // What was open from inside when somebody last looked would be open now. That may have been a moment ago.
      if (!this.isClosedOff()) throw new MachineEnded('closed');
      check();
      const { ref, found } = await this.findOrMake(record.id, setup, free);
      check();
      const at: Awake = { id, ref, line: null, since: clock.now(), idleSince: null, sent: 0 };
      this.awake = at;
      this.look();
      await place.wake(ref);
      check();
      // On the Mac somebody may have switched all of them off meanwhile, and saw none that was on.
      if (!readSetup()?.isOn) throw new MachineEnded('taken');
      this.opening = place.line(ref);
      const line = (at.line = await MachineLine.open(this.opening, place.folders(ref), this.deps.lineOptions));
      check();
      store.used(id, clock.now());
      return { line, folders: place.folders(ref), found };
    } catch (error) {
      await this.off();
      // Why nobody wants it any more says more than what came of that.
      check();
      if (error instanceof MachineEnded) throw error;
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

  /** Whatever else of this set-up is on goes off before. */
  private async findOrMake(id: string, setup: SetupRecord, free: number): Promise<{ ref: string; found: Found }> {
    const { place, store, clock } = this.deps;
    const there = (await place.list()).filter(({ ref }) => ref.includes(setup.tag));
    for (const { ref, isOn } of there) if (isOn) await place.off(ref);
    const all = store.list();
    const { ref: known = null, bytes = 0, threadId = null } = all.find((one) => one.id === id) ?? {};
    const others = all.reduce((sum, one) => sum + one.bytes, -bytes);
    if (known !== null && there.some(({ ref }) => ref === known)) {
      if (others + bytes > MACHINE_LIMITS.allBytes) throw new MachineEnded('all_full');
      return { ref: known, found: 'asleep' };
    }
    if (known !== null) store.unmade(id);
    // One that the app did not live to write down.
    for (const { ref } of there) if (ref.includes(id)) await place.remove(ref);
    const size = sizeFor(setup.size, free, others);
    const ref = await place.make({ id, size });
    store.made(id, ref, size, clock.now());
    const wasUsed = threadId !== null && store.wasUsedIn(threadId);
    return { ref, found: known !== null || wasUsed ? 'lost' : 'new' };
  }

  /** From outside. Only after a look that says so it counts as off. */
  private async off(): Promise<void> {
    const at = this.awake;
    if (!at) return;
    const { line } = at;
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
  private whyGone(): MachineEnded {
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
    if (why.why === 'away') why = this.whyGone();
    if (!quietly) this.endWaits((one) => isMeant(one.machineId), why);
    for (const [stop, id] of this.byOwner) if (isMeant(id)) stop.abort(why);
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
    const { place, store } = this.deps;
    const stopped = this.stop(machineId);
    await this.inRow(async () => {
      const record = store.get(machineId);
      if (!record) return;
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
    const { store, clock } = this.deps;
    for (const [ref, id] of this.away) await this.inRow(() => (this.away.has(ref) ? this.offFor(ref, id) : Promise.resolve()));
    const at = this.awake;
    if (!at) {
      if (this.away.size > 0) return;
      this.stopLooking?.();
      this.stopLooking = null;
      return;
    }
    if (at.line?.ended) return this.stop(at.id, new MachineEnded('away'));
    if (!this.deps.setup()?.isOn) return this.stop(at.id, new MachineEnded('taken'));
    const free = await this.deps.freeBytes();
    if (free < MACHINE_LIMITS.leastFreeBytes) return this.stop(at.id, new MachineEnded('mac_full', macFullWords(free)));
    await this.measure(at);
    if (this.awake !== at) return;
    if (store.list().reduce((sum, { bytes }) => sum + bytes, 0) > MACHINE_LIMITS.allBytes) return this.stop(at.id, new MachineEnded('all_full'));
    const isUnused = (): boolean => at.idleSince !== null && clock.now() - at.idleSince >= MACHINE_LIMITS.sleepAfterMs;
    if (isUnused()) await this.inRow(async () => (this.awake === at && isUnused() ? this.off() : undefined));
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
