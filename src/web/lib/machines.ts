import type { RunAccessSnapshot } from '../../shared/access.js';
import { showHidden } from '../../shared/hidden-signs.js';
import {
  isClosedOff, MACHINE_END_WORDS, MACHINE_STATE_WORDS, MACHINES_COMMAND,
  type MachineEnd, type MachineNews, type MachinesOverview, type MachineStep, type MachineTool, type MachineView, type MadeFile, type WallCheck,
} from '../../shared/machines.js';
import { inOrder, isBuiltIn, type MessageRecord, type ProviderHealth, type ProviderId, type RunRecord } from '../../shared/types.js';
import { agentName, formatMoment, joinNames } from '../../shared/wording.js';
import type { AccessBlock } from './access.js';
import { typeOfFile } from './api-machines.js';
import { formatCount, formatSpan } from './work.js';

// Numbers

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** `84 KB`, `14 MB`, `6.4 GB` */
export function formatSize(bytes: number): string {
  if (bytes < MB - KB / 2) return `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / KB)).toLocaleString('en-US')} KB`;
  // The biggest that still rounds to less than the next size.
  const [all, unit] = bytes < GB - MB / 2 ? [bytes / MB, 'MB'] : [bytes / GB, 'GB'];
  return `${all < 9.95 ? Number(all.toFixed(1)) : Math.round(all)} ${unit}`;
}

/** `under 1 min`, `4 min`. For what goes on while somebody looks: seconds would only make it restless. */
export const formatMinutes = (ms: number): string => (ms < 60_000 ? 'under 1 min' : formatSpan(Math.floor(ms / 60_000) * 60_000));

// What comes out of a workspace is only ever shown as text

/** Colours of a terminal say nothing here. Whatever else cannot be seen gets a mark in its place. */
export const plainOutput = (text: string): string =>
  showHidden(text.replace(/\u001b\[[\d;]*[mK]/g, '').replace(/\p{Zs}/gu, ' ').replace(/\r\n?/g, '\n').replace(/\p{Cs}/gu, '\ufffd')).trimEnd();

/** The word of an AI, on one line. */
export const plainLine = (text: string): string => plainOutput(text).replace(/\s+/g, ' ').trim();

// Who may use it

/** Null: it can. */
export function workspaceBlock(agent: ProviderId, overview: MachinesOverview, providers: readonly ProviderHealth[]): AccessBlock {
  if (!isBuiltIn(agent)) return 'linked';
  if (!overview.setup?.agents.includes(agent)) return 'mac';
  const health = providers.find(({ provider }) => provider === agent);
  if (health?.capabilities.machine === 'too_old') return 'too_old';
  if (health && health.capabilities.machine !== 'yes') return health.transport === 'api' ? 'paid' : 'connection';
  return null;
}

/** Those who may ever use one and are there, in the usual order. */
export const allowedAgents = (overview: MachinesOverview | null): ProviderId[] => inOrder(overview?.setup?.agents ?? []);

/** `Claude, Antigravity and Grok` */
export const nameAllowed = (overview: MachinesOverview | null): string => joinNames(allowedAgents(overview).map(agentName));

// What a conversation has used

const accessOf = (run: RunRecord): Partial<RunAccessSnapshot> => (run.configSnapshot?.access ?? {}) as Partial<RunAccessSnapshot>;

/** Whether this question was asked with the workspace. */
export const isInWorkspace = (run: RunRecord | null | undefined): boolean => Boolean(run && accessOf(run).machine);

/** The same run after its question went on without the workspace. */
export function withoutWorkspace(run: RunRecord): RunRecord {
  const { machine: _machine, ...access } = accessOf(run);
  return { ...run, configSnapshot: { ...run.configSnapshot, access } };
}

/** What was used here that never goes together with a workspace. Null: nothing. */
export function otherUsed(runs: readonly RunRecord[]): string | null {
  for (const run of runs) {
    const { connections, projectId, projectName } = accessOf(run);
    if (connections?.[0]) return connections[0].name;
    if (projectId) return projectName ?? 'a folder of yours';
  }
  return null;
}

// States

/** `Claude is working`, `Asleep` */
export const describeState = ({ state, work }: Pick<MachineView, 'state' | 'work'>): string =>
  work && state === 'working' ? `${agentName(work.agent)} is working` : MACHINE_STATE_WORDS[state];

/** For the one row in "Your AIs": what counts most of all of them. */
export function describeAll(overview: MachinesOverview): string {
  if (overview.setup?.isOn === false) return 'Switched off';
  const works = overview.machines.find(({ state }) => state === 'working');
  if (works) return describeState(works);
  if (overview.machines.some(({ state }) => state === 'waking')) return MACHINE_STATE_WORDS.waking;
  if (overview.machines.some(({ state }) => state === 'away')) return MACHINE_STATE_WORDS.away;
  if (overview.machines.some(({ state }) => state === 'awake')) return MACHINE_STATE_WORDS.awake;
  return overview.machines.length === 0 ? 'None yet' : formatCount(overview.machines.length, 'workspace');
}

export const isOn = (state: MachineView['state']): boolean => state === 'waking' || state === 'awake' || state === 'working';

const DAY_MS = 24 * 60 * 60_000;
export const describeUnused = ({ usedAt }: Pick<MachineView, 'usedAt'>, now: number): string =>
  `Not used for ${formatCount(Math.floor((now - usedAt) / DAY_MS), 'day')}`;

/** Whether an answer waits for a workspace, and behind whom. */
export function describeWait({ wait }: MachineNews): string | null {
  if (!wait) return null;
  return wait.behind ? `Waits for the workspace. ${agentName(wait.behind.agent)} is still at work there.` : 'Waits for the workspace.';
}

// The wall

/** What was tried from inside, in words. A way that a newer app knows gets no words here, and still counts. */
const WAYS: Partial<Record<string, readonly [closed: string, open: string]>> = {
  this_mac: ['Cannot reach your Mac', 'It can reach your Mac'],
  home_network: ['Cannot reach your home network', 'It can reach your home network'],
  tailnet: ['Cannot reach your other devices over Tailscale', 'It can reach your other devices over Tailscale'],
  own_address: ['Cannot reach your own internet address', 'Your router answers on your own internet address'],
  metadata: ['Cannot reach the address where a rented computer keeps its keys', 'It can reach the address where a rented computer keeps its keys'],
  ipv6: ['No way out over IPv6', 'There is a way out over IPv6'],
  mail: ['Cannot send mail by itself', 'It can send mail by itself'],
  vpn: ['No VPN is on', 'A VPN is on'],
};

export interface WallWords {
  text: string;
  /** Null gets no tick and no cross. */
  isGood: boolean | null;
}

export function describeWall({ lines }: WallCheck): WallWords[] {
  return lines.flatMap(({ to, found }): WallWords[] => {
    if (to === 'internet') {
      if (found === 'open') return [{ text: 'Reaches the internet', isGood: true }];
      return [{ text: found === 'closed' ? 'Does not reach the internet' : 'Not tried: the internet', isGood: null }];
    }
    const words = WAYS[to];
    if (!words) return [];
    if (found === 'not_tried') return [{ text: `Not tried: ${words[0].charAt(0).toLowerCase()}${words[0].slice(1)}`, isGood: null }];
    return [{ text: found === 'closed' ? words[0] : words[1], isGood: found === 'closed' }];
  });
}

/** `Closed off · checked today 10:12` */
export function describeCheck(wall: WallCheck | null, now = Date.now()): string {
  if (!wall) return 'Not checked yet';
  if (!isClosedOff(wall)) return 'Stays closed';
  const isToday = new Date(wall.at).toDateString() === new Date(now).toDateString();
  return `Closed off · checked ${isToday ? 'today ' : ''}${formatMoment(wall.at, now)}`;
}

/** What stands in the way, for somebody who is not at the Mac. Null: nothing. */
export function whyStaysClosed(wall: WallCheck | null): string | null {
  if (!wall || isClosedOff(wall)) return null;
  if (wall.lines.some(({ to, found }) => (to as string) === 'vpn' && found === 'open')) {
    return `A VPN is on, so the workspace stays closed. Allow it on your Mac: \`${MACHINES_COMMAND}\``;
  }
  return `The workspace stays closed until you have looked at it on your Mac: \`${MACHINES_COMMAND}\``;
}

// Why an answer had to stop

/** From the words that came with it, which are fixed but for the free space. Null: another reason. */
export function endOf(words: string | null | undefined): MachineEnd | null {
  if (!words) return null;
  const known = (Object.keys(MACHINE_END_WORDS) as MachineEnd[]).find((why) => words.startsWith(MACHINE_END_WORDS[why].split('.')[0]!));
  if (known) return known;
  if (words.startsWith('Your Mac has ')) return 'mac_full';
  return words.includes(MACHINES_COMMAND) || /stays closed|update first/.test(words) ? 'closed' : null;
}

// Steps

const DOES: Record<Exclude<MachineTool, 'workspace_run'>, string> = {
  workspace_job: 'Looked after a command',
  workspace_read: 'Read',
  workspace_write: 'Wrote',
  workspace_change: 'Changed',
};

const lastPart = (path: string): string => plainLine(path).split('/').filter(Boolean).at(-1) ?? '';

/** What a step was for: the word of the AI, or else what it did. */
export function stepTitle({ tool, why, command }: Pick<MachineStep, 'tool' | 'why' | 'command'>): string {
  const word = plainLine(why);
  if (word) return word;
  if (tool === 'workspace_run') return plainLine(command) || 'A command';
  if (tool === 'workspace_job') return DOES[tool];
  return `${DOES[tool]} ${lastPart(command) || 'a file'}`;
}

/** How it ended, as the workspace says. Nobody has proved it, so it never gets a tick. */
export function stepEnd(step: Pick<MachineStep, 'state' | 'exitCode' | 'startedAt' | 'endedAt'>, now: number): string {
  const took = formatSpan(Math.max(0, (step.endedAt ?? now) - step.startedAt));
  switch (step.state) {
    case 'running':
      return `Still running for ${formatMinutes(now - step.startedAt)}`;
    case 'done':
      return `Finished after ${took}`;
    case 'failed':
      return step.exitCode === null ? `Did not work, after ${took}` : `Ended with error ${step.exitCode} after ${took}`;
    case 'stopped':
      return `Stopped after ${took}`;
    case 'unknown':
      return 'Nobody saw how it ended';
  }
}

/** `11 steps · 4 min`: from the first start to the last end. */
export function describeSteps(steps: readonly MachineStep[]): string {
  if (steps.length === 0) return 'No steps';
  const from = Math.min(...steps.map(({ startedAt }) => startedAt));
  const to = Math.max(...steps.map(({ startedAt, endedAt }) => endedAt ?? startedAt));
  return `${formatCount(steps.length, 'step')} · ${formatMinutes(to - from)}`;
}

/** The new state of a step in its place, or behind all others. */
export function withStep(steps: readonly MachineStep[], step: MachineStep): MachineStep[] {
  const at = steps.findIndex(({ id }) => id === step.id);
  return at < 0 ? [...steps, step] : steps.with(at, step);
}

// Finished files

/** What the app can show itself. Everything else can only be saved. */
export function waysToOpen({ name, bytes, isHere }: Pick<MadeFile, 'name' | 'bytes' | 'isHere'>): 'picture' | 'pdf' | 'text' | null {
  if (!isHere) return null;
  const type = typeOfFile(name);
  if (type.startsWith('image/')) return 'picture';
  if (type === 'application/pdf') return 'pdf';
  return bytes <= MB && TEXTS.test(name) ? 'text' : null;
}
const TEXTS =
  /(?:^|\/)(?:[^/]+\.(?:txt|md|markdown|csv|tsv|json|jsonl|yaml|yml|toml|ini|conf|log|xml|html?|css|scss|svg|m?[jt]sx?|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sql|sh|bash|zsh|r|tex|srt|vtt|diff|patch)|Makefile|Dockerfile|LICENSE|README)$/i;

/** `price-list.pdf` of `out/price-list.pdf`, for the phone, which knows no folders. */
export const fileNameOf = (name: string): string => lastPart(name) || 'file';

// The next one

/** Whom to ask to try what was made here: one other AI that may use the workspace and can answer now. */
export function whoCouldTry(
  { agentId, overview, providers, ready }:
  { agentId: ProviderId; overview: MachinesOverview | null; providers: readonly ProviderHealth[]; ready: readonly ProviderId[] },
): ProviderId | null {
  if (!overview?.setup?.isOn) return null;
  return inOrder(ready).find((id) => id !== agentId && workspaceBlock(id, overview, providers) === null) ?? null;
}

export const tryItText = (who: ProviderId, made: ProviderId): string =>
  `@${who} Try out what ${agentName(made)} made in the workspace. Run it, look for mistakes, say what you found.`;

/** Only what somebody could try: something was finished, or a file was written. */
export const isWorthTrying = (message: Pick<MessageRecord, 'status'>, steps: readonly MachineStep[], made: readonly MadeFile[]): boolean =>
  message.status === 'completed' && (made.length > 0 || steps.some(({ tool, state }) => state === 'done' && tool !== 'workspace_read' && tool !== 'workspace_job'));
