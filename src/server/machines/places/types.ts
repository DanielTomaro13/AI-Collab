import type { ChildProcess } from 'node:child_process';
import type { MachineSize } from '../../../shared/machines.js';

export interface MachineSpec {
  /** Of the row in the database. The place makes its reference from it, so that a machine nobody remembers can be told. */
  id: string;
  size: MachineSize;
}

/** What a place does while it makes one. `bytes`: of a download, so far and in all. */
export interface MakeStep {
  at: 'program' | 'linux' | 'start';
  bytes?: { done: number; all: number };
}

/** Whether machines are possible here, and if not, what is missing. */
export type PlaceCheck =
  | { isPossible: true }
  | { isPossible: false; why: 'chip' | 'system' | 'space' | 'virtualization' | 'program'; needed?: string; found?: string };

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

/** One kind of computer for the agents. It only knows how to make, start, stop and delete one. */
export interface Place {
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
  /** What is really there, whatever the database says. */
  list(): Promise<{ ref: string; isOn: boolean }[]>;
  /**
   * Starts the helper with `helperArgs()`. Its input and output are the line. A place may wake a machine by this, so only
   * whoever holds the machine opens one, and only between `wake` and `off`.
   */
  line(ref: string): ChildProcess;
}
