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

/** What the owner types on the Mac to set workspaces up. */
export const MACHINES_COMMAND = 'npm run workspaces';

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

/** The ways out of a machine. All but the first have to be closed. */
export const WALL_WAYS = ['internet', 'this_mac', 'home_network', 'tailnet', 'own_address', 'metadata', 'ipv6', 'mail'] as const;

/** One of them, tried from inside. A VPN is looked at from the Mac, and it has a line only when one takes the whole traffic. */
export interface WallLine {
  to: (typeof WALL_WAYS)[number] | 'vpn';
  /** `not_tried` never gets a tick. */
  found: 'open' | 'closed' | 'not_tried';
  /** The address that was tried. */
  tried?: string;
  /** Why the internet is not there: `names`: no name server answers. `offline`: the Mac does not reach it either. */
  why?: 'names' | 'offline';
  /** Stands for this VPN or this router at home, so that one yes of the owner counts for it from then on. */
  sign?: string;
}

export interface WallCheck {
  at: number;
  lines: WallLine[];
  /** For which network, system, program and rules. When one of them has changed, this check says nothing any more. Empty: nothing could be tried. */
  checkedFor: string;
  /** The signs of the VPNs and routers for which the owner chose to go on. The next check takes them over. */
  yesTo?: string[];
}

/** What the owner may pass over, because it is not a hole in the workspace: a VPN, and a router that answers under the home's own address. */
export const needsYes = ({ lines, yesTo = [] }: WallCheck): WallLine[] =>
  lines.filter(({ to, found, sign }) => (to === 'vpn' || to === 'own_address') && found === 'open' && !(sign && yesTo.includes(sign)));

/**
 * Whether what the wall has to keep closed was closed when somebody last tried. Without the internet nothing was proven,
 * because something that reaches nothing at all looks closed off as well. The same goes for a Mac that could not be tried.
 * Everything else that could not be tried only gets no tick.
 */
export const isClosedOff = (wall: WallCheck | null): boolean =>
  wall !== null &&
  wall.lines.some(({ to, found }) => to === 'internet' && found === 'open') &&
  wall.lines.some(({ to, found }) => to === 'this_mac' && found === 'closed') &&
  wall.lines.every(({ to, found }) => found !== 'open' || to === 'internet' || to === 'vpn' || to === 'own_address') &&
  needsYes(wall).length === 0;

/** Only these get a tick. */
export const isGood = ({ to, found }: WallLine): boolean => found === (to === 'internet' ? 'open' : 'closed');

/** What the reader calls the computer: whoever sits at it reads `this Mac`, whoever has the app, perhaps on a phone, `your Mac`. */
type MacWords = 'this Mac' | 'your Mac';

/** One line for the owner. */
export function wallWords({ to, found, tried, why }: WallLine, mac: MacWords = 'this Mac'): string {
  const at = tried ? ` (tried ${tried})` : '';
  const names: Partial<Record<WallLine['to'], string>> = {
    this_mac: mac, home_network: 'your home network', tailnet: 'your Tailscale devices',
    metadata: 'the address where a rented computer keeps its keys', ipv6: 'other computers by their new addresses (IPv6)', mail: 'mail servers',
  };
  if (to === 'internet') {
    if (found === 'open') return 'Reaches the internet';
    if (found === 'not_tried' && !why) return 'Not tried.';
    if (why === 'offline') return `${mac === 'this Mac' ? 'This' : 'Your'} Mac does not reach the internet directly, so nothing was proven.`;
    if (why === 'names') return 'The workspace finds no name server, so it does not reach the internet. Networks of companies, schools and hotels sometimes close this.';
    return 'The workspace does not reach the internet.';
  }
  if (to === 'vpn') return found === 'open' ? 'A VPN is on. The workspace would be inside that network too.' : `No VPN takes the traffic of ${mac}`;
  if (to === 'own_address') {
    if (found === 'open') return `Your router answers on your internet address${at}.`;
    return found === 'closed' ? 'Your router does not answer on your internet address' : 'Not tried: the app does not know the internet address of your home.';
  }
  // An app from before the last update may be told of a way that it does not know.
  const what = names[to] ?? 'a place that has to stay closed';
  if (found === 'open') return `The workspace can reach ${what}${at}, so it stays closed.`;
  if (found === 'closed') return `Cannot reach ${what}${at}`;
  const nobody: Partial<Record<WallLine['to'], string>> = {
    this_mac: `Not tried: ${mac} is in no network.`, home_network: `Not tried: your router does not answer ${mac} either.`, tailnet: 'Not tried: Tailscale is off.',
    metadata: 'Not tried: nobody has the address where a rented computer keeps its keys.', ipv6: `Not tried: ${mac} has no new address (IPv6).`,
    mail: `Not tried: ${mac} does not reach a mail server either.`,
  };
  return nobody[to] ?? 'Not tried.';
}

/** `good` gets a tick, `none` nothing, `bad` is a hole, and with `look` the owner decides. */
export interface WallMark {
  mark: 'good' | 'none' | 'bad' | 'look';
  words: string;
}
/** These say something only where they could be tried. At most homes nobody has such an address. */
const ONLY_IF_TRIED: readonly WallLine['to'][] = ['own_address', 'metadata', 'ipv6', 'mail'];

/** What was tried from inside, line by line, the same on the Mac and in the app. */
export const wallMarks = ({ lines, yesTo = [] }: WallCheck, mac?: MacWords): WallMark[] =>
  lines.filter(({ to, found }) => found !== 'not_tried' || !ONLY_IF_TRIED.includes(to)).map((line) => {
    const words = wallWords(line, mac);
    if (isGood(line)) return { mark: 'good', words };
    if (line.found === 'not_tried') return { mark: 'none', words };
    if (line.sign === undefined) return { mark: 'bad', words };
    return { mark: 'look', words: yesTo.includes(line.sign) ? `${words} You said to go on with it.` : words };
  });

/**
 * Why nothing may start. Null when it is closed off. For whoever reads it in the app it says what to do about it. The page on
 * the Mac has a button for a yes, so it takes `this Mac` and no way to `allow` it.
 */
export function whyClosed(
  wall: WallCheck | null, { mac = 'your Mac', allow = `allow it on your Mac: \`${MACHINES_COMMAND}\`` }: { mac?: MacWords; allow?: string } = {},
): string | null {
  if (isClosedOff(wall)) return null;
  if (!wall?.checkedFor) return 'Nobody has checked yet whether the workspace is closed off.';
  const hole = wall.lines.find(({ to, found }) => found === 'open' && !['internet', 'vpn', 'own_address'].includes(to)) ?? wall.lines.find((line) => line.to === 'internet' && !isGood(line));
  if (hole) return wallWords(hole, mac);
  const [asks] = needsYes(wall);
  if (asks?.to === 'vpn') return `A VPN is on, so the workspace stays closed. Switch it off${allow ? `, or ${allow}` : ' and check again.'}`;
  if (asks) return `Your router answers on your internet address, so the workspace stays closed.${allow ? ` A${allow.slice(1)}` : ''}`;
  return wallWords({ to: 'this_mac', found: 'not_tried' }, mac);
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

/** A question that waits, because one answer at a time uses a workspace. */
export interface MachineWait {
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
  since: number;
  /** Who has it now. `title`: of that conversation. Null while a workspace is only being switched on or off. */
  behind: { threadId: string; title: string; agent: ProviderId } | null;
}

export interface MachinesOverview {
  setup: MachineSetup | null;
  /** It was set up, but on another Mac or in another folder. */
  isElsewhere?: true;
  machines: MachineView[];
  waits: MachineWait[];
  /** What all of them take on the Mac. */
  bytes: number;
}

/** Comes as `machine.updated` to a conversation each time it stands differently with its workspace. */
export interface MachineNews {
  machine: MachineView | null;
  wait: MachineWait | null;
}

/** The page of one workspace. */
export interface MachineDetail extends MachineView {
  /** Null: it is made with the next question. */
  size: MachineSize | null;
  /** What has left it since it was made, counted outside. */
  sentBytes: number;
  /** The last lines that came out of what runs now. From the machine, so only ever shown as text. */
  lines: string;
  /** The newest first. */
  steps: MachineStep[];
}

/** What an answer did in a workspace. */
export interface MachineAnswer {
  steps: MachineStep[];
  made: MadeFile[];
  /** So many more are only in the workspace, because an answer brings no more than `madeFiles`. */
  moreMade?: number;
  /** What left the workspace while the answer was written, counted outside. Null: not counted. */
  sentBytes: number | null;
  /** The workspace ended before the answer did. After `time` a tap goes on: `goOnText`. */
  endedBy?: MachineEnd;
}

/** What only takes away. Whatever gives more is done on the Mac. */
export interface LowerMachines {
  isOn?: false;
  withoutAgents?: ProviderId[];
}

/** Stands beside a refusal: set it up on the Mac first, this conversation has used what never goes together with it, or somebody is at work in it. */
export type MachineCode = 'machine_needs_mac' | 'machine_not_together' | 'machine_in_use' | 'machine_asleep';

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

/** A file of any kind that the owner sends along for the workspace. `messageId`: null until that message is sent. */
export interface GivenFile {
  id: string;
  messageId: string | null;
  name: string;
  bytes: number;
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

/**
 * Why a workspace could not start, or why it ended before the answer did. `stopped`: by the owner. `taken`: the owner does not
 * want it to be used any more, by this AI or here. `time`: an answer may use it only for so long. `mac_full`, `all_full`: no room on the Mac, or not for more workspaces. `away`: it does not
 * answer. `closed`: something on the Mac has to be looked at first, and the words say what. `app`: the app itself ends.
 */
export type MachineEnd = 'stopped' | 'taken' | 'time' | 'mac_full' | 'all_full' | 'away' | 'closed' | 'app';

/** What a tap on "Go on" sends, to the AI that began. */
export const GO_ON = 'Go on';

const FILES_STAY = 'The files are still there.';
/** Read by the owner. */
export const MACHINE_END_WORDS: Record<MachineEnd, string> = {
  stopped: `You stopped the workspace. ${FILES_STAY}`,
  taken: `You took the workspace away. ${FILES_STAY}`,
  time: `Stopped after ${MACHINE_LIMITS.answerMs / MINUTE} minutes. ${FILES_STAY}`,
  mac_full: `Your Mac is nearly full. The workspace needs ${MACHINE_LIMITS.leastFreeBytes / GB} GB of free space.`,
  all_full: `Your workspaces take up all of the ${MACHINE_LIMITS.allBytes / GB} GB they may. Delete one that you do not need any more.`,
  away: `The workspace does not answer. ${FILES_STAY}`,
  closed: `The workspace stays closed until you have looked at it on your Mac: ${MACHINES_COMMAND}`,
  app: `The workspace was switched off, because AI-Collab stopped on your Mac. ${FILES_STAY}`,
};
export const macFullWords = (freeBytes: number): string =>
  `Your Mac has ${Math.max(0, Math.floor(freeBytes / GB))} GB left. The workspace needs ${MACHINE_LIMITS.leastFreeBytes / GB}.`;
