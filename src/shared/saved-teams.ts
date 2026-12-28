import { z } from 'zod';
import {
  CouncilLensSchema,
  MAX_AGENTS_PER_RUN,
  MAX_JOB_CHARS,
  MAX_RELAY_STEPS,
  ProviderIdSchema,
  QualityTierSchema,
  RelayStepConfigSchema,
  RunModeSchema,
  type ProviderId,
  type RelayStepConfig,
  type RunRecord,
} from './types.js';

export const MAX_SAVED_TEAMS = 30;
export const MAX_TEAM_NAME_CHARS = 40;

/** What an agent does in a team, in the owner's own words. */
export type TeamJobs = Partial<Record<ProviderId, string>>;

/** Why a team cannot be saved like this, or null. The editor and the server say the same. */
export function teamProblem(team: {
  name: string;
  mode: string;
  agents: readonly ProviderId[];
  steps: readonly { agentId: ProviderId }[];
}): string | null {
  if (!team.name.trim()) return 'Give the team a name.';
  if (team.mode === 'relay') {
    const agents = new Set(team.steps.map((step) => step.agentId));
    return agents.size < 2 ? 'Give the steps to at least two agents.' : null;
  }
  if (team.agents.length === 0) return 'Pick at least one agent.';
  if (team.mode !== 'parallel' && team.agents.length < 2) {
    return 'Pick at least two agents, so that they can work together.';
  }
  return null;
}

/**
 * Everything the owner chooses once and starts with again. What agents may do beyond reading the
 * web and one folder is never part of it: that is decided in each conversation.
 */
export const TeamSettingsSchema = z
  .object({
    name: z.string().trim().max(MAX_TEAM_NAME_CHARS),
    mode: RunModeSchema,
    agents: z.array(ProviderIdSchema).max(MAX_AGENTS_PER_RUN).default([]),
    jobs: z.partialRecord(ProviderIdSchema, z.string().trim().max(MAX_JOB_CHARS)).default({}),
    /** The steps of a relay, in order. They name its agents. */
    steps: z.array(RelayStepConfigSchema).max(MAX_RELAY_STEPS).default([]),
    quality: QualityTierSchema.default('fast'),
    lens: CouncilLensSchema.default('balanced'),
    /** Who writes the final answer when the agents work it out together. */
    moderator: z.union([ProviderIdSchema, z.literal('auto')]).default('auto'),
    webAccess: z.boolean().default(false),
    workspaceId: z.string().min(1).max(128).nullable().default(null),
  })
  .superRefine((team, ctx) => {
    const problem = teamProblem(team);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  })
  .transform(tidyTeam);
export type TeamSettings = z.infer<typeof TeamSettingsSchema>;

/** The team as it was chosen for a conversation. Changing the saved team later does not change it. */
export const ThreadTeamSchema = z
  .object({ id: z.string().min(1).max(64) })
  .and(TeamSettingsSchema);
export type ThreadTeam = z.infer<typeof ThreadTeamSchema>;

export type SavedTeam = ThreadTeam & {
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
};

export const SaveTeamSchema = z.object({
  team: TeamSettingsSchema,
  /** `updatedAt` of the version that was changed; missing for a new team. */
  basedOn: z.number().int().optional(),
});

/** The team a question was asked with, as it was then. */
export function readRunTeam(run: RunRecord): ThreadTeam | null {
  return ThreadTeamSchema.safeParse(run.configSnapshot?.team).data ?? null;
}

/** Who does what in a team. In a relay the steps say so, and an agent counts with its first one. */
export function jobsOfTeam(team: Pick<TeamSettings, 'mode' | 'jobs' | 'steps'>): TeamJobs {
  if (team.mode !== 'relay') return team.jobs;
  const jobs: TeamJobs = {};
  for (const { agentId, job } of team.steps) if (job) jobs[agentId] ??= job;
  return jobs;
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

/** Two names are the same when only capitals or spaces differ. */
export function teamNameKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

interface TeamDraft {
  name: string;
  mode: z.infer<typeof RunModeSchema>;
  agents: ProviderId[];
  jobs: TeamJobs;
  steps: z.infer<typeof RelayStepConfigSchema>[];
  quality: z.infer<typeof QualityTierSchema>;
  lens: z.infer<typeof CouncilLensSchema>;
  moderator: ProviderId | 'auto';
  webAccess: boolean;
  workspaceId: string | null;
}

/** Leaves out what the chosen way of working does not use. */
export function tidyTeam(team: TeamDraft): TeamDraft {
  const relay = team.mode === 'relay';
  const council = team.mode === 'council';
  const agents = [...new Set(relay ? team.steps.map((step) => step.agentId) : team.agents)];
  const jobs: TeamJobs = {};
  for (const agent of relay ? [] : agents) {
    const job = team.jobs[agent]?.trim();
    if (job) jobs[agent] = job;
  }
  return {
    ...team,
    agents,
    jobs,
    steps: relay ? team.steps : [],
    lens: council ? team.lens : 'balanced',
    moderator: council && team.moderator !== 'auto' && agents.includes(team.moderator) ? team.moderator : 'auto',
  };
}
