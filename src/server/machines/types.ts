import type {
  GivenFile, LowerMachines, MachineAnswer, MachineDetail, MachineNews, MachinesOverview, MadeFile, ThreadMachine,
} from '../../shared/machines.js';
import type { TurnGateway } from '../../shared/connections.js';
import type { ProviderId } from '../../shared/types.js';
import type { ChangeResult } from '../changes/types.js';
import { needsMac } from './apart.js';
import type { FolderEntry, TextPart } from './line.js';
import { NO_PROJECTS } from './project/none.js';
import type { ProjectDoors } from './project/types.js';

/** One answer that works in the workspace of its conversation. */
export interface MachineTurnOpen {
  /** The tools, on the way that connections take as well. */
  gateway: TurnGateway;
  /** Stands in the instructions, behind the facts of the turn. */
  paragraph: string;
  /** What the owner should know before the answer comes, such as a file that did not go in. */
  notices: string[];
  /** Aborted with a `MachineEnded` when the workspace is gone before the answer is written. */
  signal: AbortSignal;
  /**
   * What it started ends, and what is finished is fetched. After a stop the workspace goes off at once instead. Never rejects.
   * Gives what came back from the project, for the record of the message. Null: nothing was looked at.
   */
  close(o?: { isStopped?: boolean }): Promise<ChangeResult | null>;
}

/** What is at a path in a machine: a folder, or a text in parts. */
export type InMachine =
  | { kind: 'folder'; entries: FolderEntry[]; next: number | null }
  | ({ kind: 'text' } & TextPart);

/** What the engine and the routes use. Nothing in here makes one larger, or gives it to somebody who may not have it. */
export interface Machines {
  // The engine

  /** Who may work in the workspace of this conversation now. Nobody: it is not set up, or it is off, or off here. */
  agentsFor(threadId: string): ProviderId[];
  /** What an AI is told about the workspace of a conversation, before anybody knows what will be there. */
  told(threadId: string): string;
  /**
   * The workspace of the conversation for one answer, awake. The run that asks first has it until `endRun`, and others wait.
   * Null: the owner chose not to wait for it, or a project is in there by now and this agent may not read files. Rejects with a
   * `MachineEnded`, or with the reason of `signal`.
   * `withoutProject`: the run was asked without the one of the conversation, so that does not go in now.
   */
  openTurn(turn: {
    threadId: string; runId: string; messageId: string; agent: ProviderId; signal: AbortSignal; withoutProject?: boolean;
  }): Promise<MachineTurnOpen | null>;
  /** No answer of this run needs it any more. After a stop it goes off at once, otherwise it stays awake for a while. */
  endRun(runId: string, o?: { isStopped?: boolean }): Promise<void>;
  /** These files go with the message that is being written down now. Throws when one is not there any more. */
  sendGiven(threadId: string, messageId: string, ids: readonly string[]): void;
  /** After a conversation was deleted. Its workspace goes along, with everything that came out of it. */
  removeLeft(threadId: string): Promise<void>;

  // The routes

  overview(): MachinesOverview;
  newsOf(threadId: string): MachineNews;
  detail(id: string): Promise<MachineDetail>;
  /** Null: every one, and nobody waits any more either. */
  stop(id: string | null): Promise<void>;
  /** An empty one in its place, with the next question. */
  fresh(id: string): Promise<void>;
  /** It is gone, and switched off in its conversation. */
  remove(id: string): Promise<void>;
  /** How it was before the answer to this message, or before the owner went back. Rejects when nothing was changed, and says why. */
  goBack(id: string, to: { to: string } | { undo: true }): Promise<{ at: number }>;
  /** For a look at its files. */
  wake(id: string): Promise<void>;
  lower(o: LowerMachines): Promise<MachinesOverview>;
  /** Tries the wall again. */
  check(): Promise<MachinesOverview>;
  /** Throws where a connection or a folder was used. Neither is chosen there any more after this. */
  switchOn(threadId: string, o: { knowsYou?: boolean }): ThreadMachine;
  switchOff(threadId: string): Promise<ThreadMachine | null>;
  /** The question of this run goes on without waiting. False: it does not wait. */
  answerWithout(runId: string): boolean;
  look(id: string, path: string, from: number): Promise<InMachine>;
  /** A file as it is. Rejects before the first piece when there is none. */
  download(id: string, path: string): Promise<{ name: string; pieces: AsyncIterable<Uint8Array> }>;
  /** A file for a message that is about to be sent. Throws where no workspace is on, and when a password or a key may be in it. */
  give(threadId: string, name: string, pieces: AsyncIterable<Uint8Array>): Promise<{ file: GivenFile; notice?: string }>;
  /** Not after all. One that was sent stays. */
  takeBack(threadId: string, id: string): Promise<void>;
  /** The files of a message once more, for the same question. Its ids are new. */
  giveAgain(threadId: string, messageId: string): Promise<string[]>;
  /** Of all messages of a conversation. */
  givenIn(threadId: string): GivenFile[];
  /** Null: this answer had no workspace. */
  answerOf(messageId: string): MachineAnswer | null;
  /** So many finished files the answers of a run have brought. */
  countMade(runId: string): number;
  /** `path`: of the copy on the Mac. Null: there is none. */
  made(id: string): { file: MadeFile; path: string | null } | null;

  // The project in it, for the engine and the routes

  readonly project: ProjectDoors;

  // The app

  /** At the start, in the background and before anything else is switched on. */
  recover(): void;
  /** Rows of long ago. */
  tidy(): void;
  /** At the normal end, after the engine. */
  end(): Promise<void>;
  /** For tests: whatever was begun is through. */
  settled(): Promise<void>;
}

const never = (): never => {
  throw needsMac();
};

/** Where nothing was set up. It changes nothing for anybody. */
export const NO_MACHINES: Machines = {
  agentsFor: () => [],
  told: () => '',
  openTurn: async () => null,
  endRun: async () => {},
  sendGiven: never,
  removeLeft: async () => {},
  overview: () => ({ setup: null, machines: [], waits: [], bytes: 0 }),
  newsOf: () => ({ machine: null, wait: null }),
  detail: async () => never(),
  stop: async () => {},
  fresh: async () => never(),
  remove: async () => never(),
  goBack: async () => never(),
  wake: async () => never(),
  lower: async () => never(),
  check: async () => never(),
  switchOn: never,
  switchOff: async () => null,
  answerWithout: () => false,
  look: async () => never(),
  download: async () => never(),
  give: async () => never(),
  takeBack: async () => {},
  giveAgain: async () => [],
  givenIn: () => [],
  answerOf: () => null,
  countMade: () => 0,
  made: () => null,
  project: NO_PROJECTS,
  recover: () => {},
  tidy: () => {},
  end: async () => {},
  settled: async () => {},
};
