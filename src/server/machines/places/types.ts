import type { ChildProcess } from 'node:child_process';
import type { MachinePlace, MachineSize, WallCheck } from '../../../shared/machines.js';

export interface MachineSpec {
  /**
   * Of the row in the database. The reference that the place makes contains it as it is. By this the app tells the machines
   * of its own set-up from those of others: only of its own it deletes the ones that nobody remembers.
   */
  id: string;
  size: MachineSize;
}

/** What a place does while it makes one. `bytes`: of a download, so far and in all. */
export interface MakeStep {
  at: 'program' | 'linux' | 'start';
  bytes?: { done: number; all: number };
}

/** Whether machines are possible here, and if not, what is missing. `folder`: `found` is the whole sentence. */
export type PlaceCheck =
  | { isPossible: true }
  | { isPossible: false; why: 'chip' | 'system' | 'space' | 'virtualization' | 'program' | 'folder'; needed?: string; found?: string };

/**
 * `not_set_up`: nothing was ever prepared here, or it was on another computer. `old_program`: this version is no longer
 * allowed. `old_rules`: the machine was made with other settings, and those of a machine never change.
 */
export type PlaceTroubleKind =
  | 'folder' | 'space' | 'download' | 'program' | 'not_set_up' | 'old_program' | 'old_rules' | 'does_not_start' | 'stays_on' | 'gone';

/** Something at the place itself stands in the way. The message is for the owner, the cause for the log. */
export class PlaceTrouble extends Error {
  constructor(readonly why: PlaceTroubleKind, message: string, cause?: unknown) {
    super(message, { cause });
  }
}

/** What is really set, read from outside. The rules of its network stand in their order, because the first that fits decides. */
export interface MachineSettings {
  size: MachineSize;
  image: string;
  rules: readonly string[];
}

/** Where things are, as seen from inside. Neither lies in the other. */
export interface MachineFolders {
  /** Where the AIs work. `from-you` and `results` are in it. */
  work: string;
  /** Where the helper keeps the whole output of commands. */
  outputs: string;
}

/**
 * Keeps how a machine is, and makes another one from that. A state is called by the id of its row, which holds that of its
 * machine. Everything here happens only while the machine is off.
 */
export interface PlaceStates {
  /** Rejects when it was not kept whole, also when `signal` ended it. What is left of it then goes with `drop` or `sweep`. */
  save(ref: string, state: string, signal: AbortSignal): Promise<void>;
  /** Rejects where `back` would have to, as far as that can be seen before. Nothing is made for it. */
  look(o: StateToGoTo): Promise<void>;
  /**
   * Gives the reference of a new machine with the content of then and the rules of now, compared from outside and off. The one of
   * now stays beside it. Rejects where anything is not as it has to be, also when `signal` ended it, and leaves none behind.
   */
  back(o: StateToGoTo & { signal?: AbortSignal }): Promise<string>;
  /** Also one that is not whole, or not there any more. */
  drop(state: string): Promise<void>;
  /** All that the program knows of, whatever the database says. */
  list(): Promise<string[]>;
  /** The most that it takes on this computer. */
  bytes(state: string): Promise<number>;
  /** Deletes what is left on the disk of saving that was ended. `list` does not know of that. `tag`: of this set-up, because others may use the same folder. */
  sweep(tag: string): Promise<void>;
}
/** `id`: of the machine. `size`: how large it was then. */
export interface StateToGoTo {
  id: string;
  state: string;
  size: MachineSize;
}

/** One kind of computer for the agents. It only knows how to make, start, stop and delete one. */
export interface Place {
  readonly kind: MachinePlace;
  check(): Promise<PlaceCheck>;
  /** Gives the reference of the new machine, which is off. */
  make(spec: MachineSpec, say?: (step: MakeStep) => void): Promise<string>;
  settings(ref: string): Promise<MachineSettings>;
  folders(ref: string): MachineFolders;
  wake(ref: string): Promise<void>;
  /** From outside, whatever runs inside. Resolves only when it is really off. */
  off(ref: string): Promise<void>;
  /** With everything in it. */
  remove(ref: string): Promise<void>;
  /** What it takes on this computer now, which is less than the size of its disk. */
  bytes(ref: string): Promise<number>;
  /** What has left it since it was switched on, counted from outside. Null: nobody counts it here. */
  sent(ref: string): Promise<number | null>;
  /** What is really there, whatever the database says. */
  list(): Promise<{ ref: string; isOn: boolean }[]>;
  /**
   * Starts the helper with `helperArgs()`. Its input and output are the line. A place may wake a machine by this, so only
   * whoever holds the machine opens one, and only between `wake` and `off`.
   */
  line(ref: string): ChildProcess;
  /**
   * Tries every way out from inside a new machine, which is deleted again. `before`: whose yes still counts. A place without
   * it has nothing to try, and nothing there gets a tick.
   */
  checkWall?(before?: WallCheck | null, signal?: AbortSignal): Promise<WallCheck>;
  /** Asked before each start. `words`: why nothing may start now, for the owner. `wall`: what to keep from now on. */
  mayStart?(wall: WallCheck | null): Promise<{ words: string | null; wall: WallCheck | null }>;
  /** Whether the program is still allowed. It asks the internet at most once a day, however often this is called. */
  lookAtVersion?(): Promise<unknown>;
  /** A place without it has no way back. */
  states?: PlaceStates;
}
