import { jobsOfTeam, type ThreadTeam } from '../../shared/saved-teams.js';
import type { MessageKind, ProviderId, RunMode } from '../../shared/types.js';
import { promptName } from '../../shared/wording.js';
import { JOB_PROMPTS } from './job-prompts.js';
import { quoteJob } from './prompts.js';

/** Those who plan the work or write the final answer have to know everybody's job. */
const COORDINATING_KINDS: ReadonlySet<MessageKind> = new Set(['team_plan', 'team_converge', 'synthesis']);

/** The part of the system prompt about jobs, or nothing when the owner gave none. */
export function describeJobs(
  team: ThreadTeam | undefined,
  turn: { agentId: ProviderId; kind: MessageKind; mode: RunMode; participants: readonly ProviderId[] },
): string {
  if (!team || turn.mode === 'relay') return '';
  const alone = turn.participants.length === 1 || (turn.mode === 'collaborate' && turn.kind === 'reply');
  const jobs = Object.entries(jobsOfTeam(team)) as [ProviderId, string][];

  if (COORDINATING_KINDS.has(turn.kind) && jobs.length > 0) {
    const planning = turn.kind === 'team_plan';
    const lines = jobs.map(([id, job]) => {
      const missing = turn.participants.includes(id) ? '' : ' (not taking part this time)';
      return `- ${promptName(id)}${missing}: ${quoteJob(job)}`;
    });
    return [
      planning ? JOB_PROMPTS.plan : JOB_PROMPTS.answer,
      ...lines,
      `${planning ? JOB_PROMPTS.planRule : JOB_PROMPTS.answerRule} ${JOB_PROMPTS.limits}`,
    ].join('\n');
  }

  const own = jobsOfTeam(team)[turn.agentId];
  if (!own) return '';
  const company = alone ? (jobs.length > 1 ? JOB_PROMPTS.alone : '') : JOB_PROMPTS.others;
  return [JOB_PROMPTS.own, quoteJob(own), JOB_PROMPTS.ownRule, company, JOB_PROMPTS.limits]
    .filter(Boolean)
    .join(' ');
}
