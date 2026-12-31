import type { ProviderId } from './types.js';

/**
 * A machine is a computer of its own for the AIs of one conversation. On the screen it is called a workspace. In the code
 * `workspace` already means the folder of a project.
 */

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** How much there may be of each. None of these numbers has been measured with real work yet, so they all stand here. */
export const MACHINE_LIMITS = Object.freeze({
  // One step of an AI
  commandChars: 20_000,
  /** The few words with which it says what a step is for. */
  whyChars: 80,
  waitMs: MINUTE,
  /** Longer waits broke somewhere in three of the four programs. */
  longestWaitMs: 4 * MINUTE,
  jobsAtOnce: 4,
  /** What comes back of the output of a command: its beginning and its end. */
  headChars: 1_500,
  tailChars: 4_500,
  /** A text that is read, and the most of it that one step gives. How much each program takes over is less or the same. */
  readBytes: 2 * MB,
  readPartBytes: 40_000,
  writeBytes: 500 * KB,

  // The whole output of commands, kept in the machine
  outputBytes: 50 * MB,
  outputsBytes: 200 * MB,
  outputsMs: 14 * DAY,

  // One answer
  steps: 200,
  answerMs: 60 * MINUTE,
  /** What the next AI is told about the state of things. */
  stateChars: 1_500,

  // Files
  filesInMessage: 10,
  fileInBytes: 25 * MB,
  madeFiles: 50,
  madeFileBytes: 25 * MB,
  madeBytes: 100 * MB,
  /** Folders below each other, and what the app looks at before it says that there is more. */
  foldersDeep: 20,
  foldersLookedAt: 1_000,
  filesLookedAt: 5_000,
  /** For a look into all folders, and for each file that is copied to the Mac. */
  filesMs: 2 * MINUTE,

  // The line to the helper
  pieceBytes: 64 * KB,
  /** Files and folders named in one answer. */
  listed: 1_000,
  /** So long after the last sign of the app the helper ends everything. */
  quietMs: 90_000,

  // The machine itself
  sleepAfterMs: 5 * MINUTE,
  /** Clocks outside the machine, for when the app is gone. */
  idleMs: 10 * MINUTE,
  longestAwakeMs: 3 * 60 * MINUTE,
  /** Between two answers one that has been awake for so long is started again, so that this clock begins anew. */
  startAgainMs: 60 * MINUTE,
  awakeAtOnce: 1,
  /** Of all machines together. */
  allBytes: 40 * GB,
  /** Unused for so long, one is offered for deletion. It is never deleted by itself. */
  offerDeleteMs: 30 * DAY,
  /** Below this much free space on the Mac nothing is started, and what runs is stopped. Looked at every so often. */
  leastFreeBytes: 5 * GB,
  lookAtSpaceMs: 10_000,

  // What the app keeps about a step
  keepStepsDays: 90,
  stepTailBytes: 4 * KB,
});

/** Half of the processors and a quarter of the memory of the Mac, but within these. The disk fills only when it is used. */
export const MACHINE_SIZES = Object.freeze({
  processors: { least: 2, most: 4 },
  memoryMb: { least: 2_048, most: 6_144 },
  diskGb: { least: 5, most: 20 },
});

export interface MachineSize {
  processors: number;
  memoryMb: number;
  diskGb: number;
}

/** From the machine and never from what an AI said. */
export const MACHINE_STATES = ['asleep', 'waking', 'awake', 'working', 'off', 'away'] as const;
export type MachineState = (typeof MACHINE_STATES)[number];

export const MACHINE_STATE_WORDS: Record<MachineState, string> = {
  asleep: 'Asleep',
  waking: 'Waking up…',
  awake: 'Awake',
  working: 'Working',
  off: 'Switched off',
  away: 'Does not answer',
};

/** `vm`: a small computer with a kernel of its own. `pretend`: a folder, only for tests and made-up answers. */
export const MACHINE_PLACES = ['vm', 'pretend'] as const;
export type MachinePlace = (typeof MACHINE_PLACES)[number];

/** One way out of the machine, tried from inside. */
export interface WallLine {
  to: 'internet' | 'this_mac' | 'home_network' | 'tailnet' | 'own_address' | 'metadata' | 'ipv6' | 'mail';
  /** `not_tried` never gets a tick. */
  found: 'open' | 'closed' | 'not_tried';
  /** The address that was tried. */
  tried?: string;
}

export interface WallCheck {
  at: number;
  lines: WallLine[];
  /** The owner chose to go on, although a VPN or the router at home was in the way. */
  goOnAnyway?: true;
}

/** What was set up once on the Mac. Without it no conversation can have a machine. */
export interface MachineSetup {
  place: MachinePlace;
  isOn: boolean;
  /** Who may ever use one. Only the Mac can add somebody. */
  agents: ProviderId[];
  size: MachineSize;
  wall: WallCheck | null;
  setUpAt: number;
}

/** What a conversation has of it. `knowsYou`: what is known about the owner goes along there. */
export interface ThreadMachine {
  isOn: boolean;
  knowsYou: boolean;
}

/** One row in the list of workspaces: the machine of one conversation. */
export interface MachineView {
  id: string;
  threadId: string;
  /** Of the conversation. */
  title: string;
  state: MachineState;
  /** Who is at work there, since when, and what for in the words of that AI. */
  work?: { agent: ProviderId; since: number; why: string };
  bytes: number;
  madeAt: number;
  usedAt: number;
  /** It was not used for a long time. */
  offersDelete: boolean;
}

export interface MachinesOverview {
  setup: MachineSetup | null;
  machines: MachineView[];
}

export const MACHINE_TOOLS = ['workspace_run', 'workspace_job', 'workspace_read', 'workspace_write', 'workspace_change'] as const;
export type MachineTool = (typeof MACHINE_TOOLS)[number];

/** `unknown`: the app or the machine went away before the end was seen. */
export type StepState = 'running' | 'done' | 'failed' | 'stopped' | 'unknown';

export interface MachineStep {
  id: string;
  messageId: string;
  agent: ProviderId;
  tool: MachineTool;
  /** The word of the AI. Nothing depends on it. */
  why: string;
  /** For a tool that works on a file its path. */
  command: string;
  state: StepState;
  exitCode: number | null;
  tail: string;
  startedAt: number;
  endedAt: number | null;
}

/** A finished file. `isHere`: the app has copied it to the Mac. One that is too large is only in the machine. */
export interface MadeFile {
  id: string;
  messageId: string;
  name: string;
  bytes: number;
  isHere: boolean;
  madeAt: number;
}

/** Why the machine did not do something, although it answers as it should. */
export const REFUSALS = [
  'not_found', 'is_folder', 'not_a_file', 'link', 'not_text', 'too_big', 'not_allowed', 'full', 'old_empty', 'old_missing',
  'old_twice', 'being_saved', 'no_such_job', 'too_many_jobs', 'failed',
] as const;
export type RefusalCode = (typeof REFUSALS)[number];

/** Read by an AI, which can do something about most of them. */
export const REFUSAL_WORDS: Record<RefusalCode, string> = {
  not_found: 'There is no such file or folder.',
  is_folder: 'This is a folder, not a file.',
  not_a_file: 'This is not an ordinary file.',
  link: 'This is a link, and links are not followed here.',
  not_text: 'This is not text. Use a command to look at it.',
  too_big: 'This is too big. Use a command that takes a part of it.',
  not_allowed: 'The system does not allow this.',
  full: 'The disk of the workspace is full. Delete what is not needed.',
  old_empty: 'The old text is empty. Say which text to replace.',
  old_missing: 'The old text is not in the file. Read the file and copy the text exactly.',
  old_twice: 'The old text is in the file more than once. Take more lines, so that it is there only once.',
  being_saved: 'The file is still being written. Try again when it is finished.',
  no_such_job: 'There is no such job.',
  too_many_jobs: `${MACHINE_LIMITS.jobsAtOnce} jobs are running already. Wait for one of them or stop it.`,
  failed: 'This did not work.',
};

/**
 * Why nothing can come through any more. `ended`: the other end went away. `odd`: what came was not an answer.
 * `silent`: nothing came in time. `closed`: the app itself is done with it.
 */
export type LineEnd = 'ended' | 'odd' | 'silent' | 'closed';

/** Read by the owner. */
export const LINE_END_WORDS: Record<LineEnd, string> = {
  ended: 'The workspace went away.',
  odd: 'The workspace answered in a way the app does not understand.',
  silent: 'The workspace does not answer.',
  closed: 'The workspace was switched off.',
};
