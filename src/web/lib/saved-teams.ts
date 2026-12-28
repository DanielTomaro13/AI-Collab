import type { AccessOverview } from '../../shared/access.js';
import {
  MAX_TEAM_NAME_CHARS,
  teamNameKey,
  tidyTeam,
  type RunTeam,
  type TeamJobs,
  type TeamSettings,
  type ThreadTeam,
} from '../../shared/saved-teams.js';
import {
  PROVIDER_IDS,
  type CouncilConfig,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RunMode,
  type RunRecord,
  type ThreadRecord,
} from '../../shared/types.js';
import {
  AGENT_META,
  MODE_LABELS,
  getProviderChipBadge,
  intentToRunMode,
  joinNames,
  listReadyProviders,
  type ComposerIntent,
} from './format.js';

/** Everything a team decides, as it is chosen in a conversation right now. */
export interface TeamSetup {
  intent: ComposerIntent;
  agents: ProviderId[];
  quality: QualityTier;
  councilConfig: CouncilConfig;
  relayConfig: RelayStepConfig[];
  webAccess: boolean;
  workspaceId: string | null;
}

/** What a team changes in a conversation when it is chosen. */
export type TeamPatch = Pick<
  ThreadRecord,
  | 'defaultAgents'
  | 'defaultMode'
  | 'defaultQuality'
  | 'councilConfig'
  | 'relayConfig'
  | 'webAccess'
  | 'workspaceId'
> & { team: ThreadTeam };

// ---------------------------------------------------------------------------
// Between a team and a conversation
// ---------------------------------------------------------------------------

/** One agent is chosen like a team too; `Ask Selected` needs somebody to compare with. */
export function intentOf(mode: RunMode, agents: readonly ProviderId[]): ComposerIntent {
  if (mode === 'collaborate') return 'team';
  return mode === 'parallel' && agents.length === 1 ? 'single' : mode;
}

export function toThreadTeam(team: ThreadTeam): ThreadTeam {
  return { ...pickSettings(team), id: team.id };
}

/** Whether agents can read this folder. Until the list has loaded nothing is known against it. */
export function folderIsThere(access: AccessOverview | null, id: string | null): boolean {
  if (!id || !access) return true;
  return access.projects.some((project) => project.id === id && project.available);
}

/** The choices of a conversation that starts with this team, without a folder that is gone. */
export function patchForTeam(
  team: ThreadTeam,
  councilConfig: CouncilConfig,
  access: AccessOverview | null,
): TeamPatch {
  const workspaceId = folderIsThere(access, team.workspaceId) ? team.workspaceId : null;
  return {
    team: { ...toThreadTeam(team), workspaceId },
    defaultAgents: team.agents,
    defaultMode: team.mode,
    defaultQuality: team.quality,
    councilConfig: { ...councilConfig, lens: team.lens, moderator: team.moderator },
    relayConfig: team.steps,
    webAccess: team.webAccess,
    workspaceId,
  };
}

/** A team with what is chosen now. Jobs belong to the agents, so they stay with them. */
export function teamFromSetup(setup: TeamSetup, name: string, jobs: TeamJobs = {}): TeamSettings {
  return tidyTeam({
    name,
    mode: intentToRunMode(setup.intent),
    agents: setup.intent === 'single' ? setup.agents.slice(0, 1) : setup.agents,
    jobs,
    steps: setup.relayConfig.map((step, i) => (step.role.trim() ? step : { ...step, role: `Step ${i + 1}` })),
    quality: setup.quality,
    lens: setup.councilConfig.lens,
    moderator: setup.councilConfig.moderator,
    webAccess: setup.webAccess,
    workspaceId: setup.workspaceId,
  });
}

export function pickSettings(team: TeamSettings): TeamSettings {
  const { name, mode, agents, jobs, steps, quality, lens, moderator, webAccess, workspaceId } = team;
  return { name, mode, agents, jobs, steps, quality, lens, moderator, webAccess, workspaceId };
}

/** The same whatever order the agents were tapped in. */
function fingerprint(team: TeamSettings): string {
  const { agents, jobs, steps, ...rest } = pickSettings(team);
  return JSON.stringify([
    PROVIDER_IDS.filter((id) => agents.includes(id)).map((id) => [id, jobs[id]?.trim() ?? '']),
    steps.map((step) => [step.agentId, stepText(step).trim()]),
    Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

export function sameTeam(a: TeamSettings, b: TeamSettings): boolean {
  return fingerprint(a) === fingerprint(b);
}

/** The same team in the same version, or none in both. */
export function sameChoice(a: ThreadTeam | null, b: ThreadTeam | null): boolean {
  return a === b || (a !== null && b !== null && a.id === b.id && sameTeam(a, b));
}

/** True when the owner changed something in the conversation after choosing the team. */
export function isChanged(team: TeamSettings, setup: TeamSetup): boolean {
  return !sameTeam(team, teamFromSetup(setup, team.name, team.jobs));
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export function modeName(mode: RunMode, agents: readonly ProviderId[]): string {
  const [only] = agents;
  return intentOf(mode, agents) === 'single' && only ? AGENT_META[only].name : MODE_LABELS[mode].label;
}

/** The team in one line: `Relay · Deep · Web`. */
export function describeTeam(team: TeamSettings, access: AccessOverview | null): string {
  const folder = access?.projects.find((project) => project.id === team.workspaceId)?.name;
  return [
    modeName(team.mode, team.agents),
    team.quality === 'deep' ? 'Deep' : 'Fast',
    ...(team.webAccess ? ['Web'] : []),
    ...(folder ? [folder] : []),
  ].join(' · ');
}

/** Who does what, in one line: `ChatGPT: writes the text · Claude: checks it`. */
export function describeWho(team: TeamSettings): string {
  if (team.mode === 'relay') {
    return team.steps.map((step) => `${AGENT_META[step.agentId].name}: ${stepText(step)}`).join(' → ');
  }
  const jobs = team.agents.flatMap((id) =>
    team.jobs[id] ? [`${AGENT_META[id].name}: ${team.jobs[id]}`] : [],
  );
  return jobs.length > 0 ? jobs.join(' · ') : joinNames(team.agents.map((id) => AGENT_META[id].name));
}

/** Who of the team cannot answer right now, in one sentence. */
export function describeAbsent(team: readonly ProviderId[], providers: ProviderHealth[]): string | null {
  const ready = listReadyProviders(providers);
  const absent = team.filter((id) => !ready.includes(id));
  if (providers.length === 0 || absent.length === 0) return null;
  const why = absent.map((id) => {
    const { badgeText } = getProviderChipBadge(providers.find((p) => p.provider === id));
    const limit = `has reached its limit${badgeText?.startsWith('Resets ') ? ` until ${badgeText.slice(7)}` : ''}`;
    return `${AGENT_META[id].name} ${ABSENT_WORDS[badgeText ?? ''] ?? limit}`;
  });
  const others = team.length - absent.length;
  if (others === 0) return `${joinNames(why)}.`;
  return `${joinNames(why)}. ${others === 1 ? 'The other one works' : 'The others work'} without ${
    absent.length === 1 ? AGENT_META[absent[0]!].name : 'them'
  }.`;
}

const ABSENT_WORDS: Record<string, string> = {
  '': 'is not ready',
  Off: 'is switched off',
  'Log in': 'is not signed in',
  'Short break': 'takes a short break',
  'Not ready': 'is not ready',
};

/** Shortens a text to about `max` characters, at a space when there is one. */
export function shorten(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:–-]+$/, '')}…`;
}

/** `Copy of News`, or with a number when that is taken as well. */
export function copyName(name: string, taken: readonly string[]): string {
  const keys = new Set(taken.map(teamNameKey));
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const prefix = 'Copy of ';
    const next = `${prefix}${name.slice(0, MAX_TEAM_NAME_CHARS - prefix.length - suffix.length).trim()}${suffix}`;
    if (!keys.has(teamNameKey(next))) return next;
  }
}

// ---------------------------------------------------------------------------
// Steps of a relay
// ---------------------------------------------------------------------------

const MAX_STEP_LABEL_CHARS = 40;
/** Steps the app has its own instructions for. */
const KNOWN_STEPS = new Set(['draft', 'critique', 'refine', 'check']);

export function stepText(step: RelayStepConfig): string {
  return step.job ?? step.role;
}

/** What the owner writes is the instruction itself, and its beginning names the step. */
export function withStepText(step: RelayStepConfig, text: string): RelayStepConfig {
  const { agentId } = step;
  if (!text.trim() || KNOWN_STEPS.has(text.trim().toLowerCase())) return { agentId, role: text };
  return { agentId, role: shorten(text, MAX_STEP_LABEL_CHARS), job: text };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export function readRunTeam(run: RunRecord): RunTeam | null {
  const team = run.configSnapshot?.team as Partial<RunTeam> | undefined;
  if (typeof team?.id !== 'string' || typeof team.name !== 'string') return null;
  return { id: team.id, name: team.name, jobs: team.jobs ?? {} };
}

/** The job an agent had in a run, whatever became of the team since. */
export function readJob(run: RunRecord, agentId: ProviderId): string | null {
  if (run.mode !== 'relay') return readRunTeam(run)?.jobs[agentId] ?? null;
  const steps = run.configSnapshot?.relayConfig;
  if (!Array.isArray(steps)) return null;
  const jobs = (steps as RelayStepConfig[]).flatMap((s) => (s.agentId === agentId && s.job ? [s.job] : []));
  return jobs.length > 0 ? jobs.join(' · ') : null;
}

const MAX_SHOWN_JOB_CHARS = 70;

/** The job beside an agent's name, short. */
export function describeJob(run: RunRecord, agentId: ProviderId): string | null {
  const job = readJob(run, agentId);
  return job && shorten(job, MAX_SHOWN_JOB_CHARS);
}

// ---------------------------------------------------------------------------
// Ideas to start from
// ---------------------------------------------------------------------------

const EMPTY_TEAM: TeamSettings = {
  name: '',
  mode: 'collaborate',
  agents: [],
  jobs: {},
  steps: [],
  quality: 'fast',
  lens: 'balanced',
  moderator: 'auto',
  webAccess: false,
  workspaceId: null,
};

/** The first of these agents that can be asked and has no part yet. */
function pick(wanted: ProviderId[], available: readonly ProviderId[], taken: ProviderId[] = []): ProviderId | null {
  return [...wanted, ...available].find((id) => available.includes(id) && !taken.includes(id)) ?? null;
}

/** Teams that are useful as they are, made of the agents this owner has. Nothing is saved by itself. */
export function teamIdeas(available: readonly ProviderId[]): TeamSettings[] {
  const writer = pick(['codex', 'claude'], available);
  const checker = writer && pick(['claude', 'antigravity'], available, [writer]);
  if (!writer || !checker) return [];
  const doubter = pick(['grok', 'antigravity'], available, [writer, checker]);
  return [
    {
      ...EMPTY_TEAM,
      name: 'Write and check',
      mode: 'relay',
      agents: [writer, checker],
      steps: [
        withStepText({ agentId: writer, role: '' }, 'Write the text'),
        withStepText({ agentId: checker, role: '' }, 'Check facts and wording, then write the final text'),
      ],
      webAccess: true,
    },
    {
      ...EMPTY_TEAM,
      name: 'For and against',
      mode: 'council',
      agents: [writer, checker, ...(doubter ? [doubter] : [])],
      jobs: {
        [writer]: 'Look for what speaks for it',
        [checker]: doubter ? 'Look at costs, effort and risks' : 'Look for what speaks against it',
        ...(doubter ? { [doubter]: 'Look for what speaks against it' } : {}),
      },
      lens: 'red-team',
    },
    {
      ...EMPTY_TEAM,
      name: 'Report with sources',
      agents: [...(doubter ? [doubter] : []), checker, writer],
      jobs: {
        ...(doubter ? { [doubter]: 'Finds the latest news and facts' } : {}),
        [checker]: doubter ? 'Checks numbers and sources' : 'Finds facts and checks the sources',
        [writer]: 'Writes the report',
      },
      quality: 'deep',
      webAccess: true,
    },
  ];
}

export function emptyTeam(agents: ProviderId[]): TeamSettings {
  return { ...EMPTY_TEAM, agents };
}
