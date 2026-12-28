import type { RunTeam, TeamJobs, ThreadTeam } from '../../shared/saved-teams.js';
import type {
  MessageKind,
  ProviderHealth,
  ProviderId,
  RelayStepConfig,
  RunMode,
} from '../../shared/types.js';
import { JOB_PROMPTS } from './job-prompts.js';
import { PROVIDER_DISPLAY_NAMES, quoteJob } from './prompts.js';

/** What a run keeps of the conversation's team. In a relay the steps already say who does what. */
export function teamForRun(team: ThreadTeam, mode: RunMode): RunTeam {
  const jobs = team.mode === 'relay' ? jobsOfSteps(team.steps) : team.jobs;
  return { id: team.id, name: team.name, jobs: mode === 'relay' ? {} : jobs };
}

function jobsOfSteps(steps: readonly RelayStepConfig[]): TeamJobs {
  const jobs: TeamJobs = {};
  for (const { agentId, job } of steps) if (job) jobs[agentId] ??= job;
  return jobs;
}

/** Those who plan the work or write the final answer have to know everybody's job. */
const COORDINATING_KINDS: ReadonlySet<MessageKind> = new Set(['team_plan', 'team_converge', 'synthesis']);

/** The part of the system prompt about jobs, or nothing when the owner gave none. */
export function describeJobs(
  team: RunTeam | undefined,
  turn: { agentId: ProviderId; kind: MessageKind; mode: RunMode; participants: readonly ProviderId[] },
): string {
  if (!team || turn.mode === 'relay') return '';
  const alone = turn.participants.length === 1 || (turn.mode === 'collaborate' && turn.kind === 'reply');
  const jobs = Object.entries(team.jobs) as [ProviderId, string][];

  if (COORDINATING_KINDS.has(turn.kind) && jobs.length > 0) {
    const planning = turn.kind === 'team_plan';
    const lines = jobs.map(([id, job]) => {
      const missing = turn.participants.includes(id) ? '' : ' (not taking part this time)';
      return `- ${id}${missing}: ${quoteJob(job)}`;
    });
    return [
      planning ? JOB_PROMPTS.plan : JOB_PROMPTS.answer,
      ...lines,
      `${planning ? JOB_PROMPTS.planRule : JOB_PROMPTS.answerRule} ${JOB_PROMPTS.limits}`,
    ].join('\n');
  }

  const own = team.jobs[turn.agentId];
  if (!own) return '';
  const company = alone ? (jobs.length > 1 ? JOB_PROMPTS.alone : '') : JOB_PROMPTS.others;
  return [JOB_PROMPTS.own, quoteJob(own), JOB_PROMPTS.ownRule, company, JOB_PROMPTS.limits]
    .filter(Boolean)
    .join(' ');
}

/**
 * Gives the steps of agents that are not ready to others of the team. Best to somebody who did not
 * write the step before it, because checking one's own text helps little.
 */
export function coverMissingSteps(
  steps: readonly RelayStepConfig[],
  ready: readonly ProviderId[],
): { steps: RelayStepConfig[]; standIns: Map<ProviderId, ProviderId[]> } {
  const team = [...new Set(steps.map((step) => step.agentId))].filter((id) => ready.includes(id));
  const standIns = new Map<ProviderId, ProviderId[]>();
  const covered = [...steps];
  if (team.length === 0) return { steps: covered, standIns };
  covered.forEach((step, i) => {
    if (team.includes(step.agentId)) return;
    const burden = (id: ProviderId) =>
      covered.filter((other) => other.agentId === id).length +
      (covered[i - 1]?.agentId === id ? 2 * covered.length : 0) +
      (covered[i + 1]?.agentId === id ? covered.length : 0);
    const [standIn] = [...team].sort((a, b) => burden(a) - burden(b));
    covered[i] = { ...step, agentId: standIn! };
    standIns.set(step.agentId, [...new Set([...(standIns.get(step.agentId) ?? []), standIn!])]);
  });
  return { steps: covered, standIns };
}

function whyMissing(health: ProviderHealth | undefined): string {
  if (health && !health.enabled) return 'is switched off';
  if (health?.circuitState === 'open_quota') return 'has reached its limit';
  const signedOut = health?.authStatus === 'expired' || health?.authStatus === 'missing';
  if (signedOut || health?.circuitState === 'open_auth') return 'is not signed in';
  return 'is not ready';
}

const names = (ids: readonly ProviderId[]): string =>
  ids.map((id) => PROVIDER_DISPLAY_NAMES[id]).join(', ').replace(/, ([^,]+)$/, ' and $1');

/** One sentence about who of the team is missing and how it goes on, or nothing. */
export function describeMissing(opts: {
  missing: readonly ProviderId[];
  working: readonly ProviderId[];
  health: readonly ProviderHealth[];
  standIns?: ReadonlyMap<ProviderId, ProviderId[]>;
}): string[] {
  const { missing, working } = opts;
  const why = (id: ProviderId) =>
    `${PROVIDER_DISPLAY_NAMES[id]} ${whyMissing(opts.health.find((h) => h.provider === id))}`;
  if (missing.length === 0) return [];
  if (opts.standIns?.size) {
    return missing.map((id) => {
      const by = opts.standIns!.get(id) ?? [];
      return `${why(id)}, so ${names(by)} ${by.length === 1 ? 'does' : 'do'} ${names([id])}'s part.`;
    });
  }
  const [only] = working;
  const rest =
    working.length === 1
      ? `${PROVIDER_DISPLAY_NAMES[only!]} works alone this time`
      : `the team works without ${missing.length === 1 ? names(missing) : 'them'}`;
  return [`${missing.map(why).join(' and ')}, so ${rest}.`];
}
