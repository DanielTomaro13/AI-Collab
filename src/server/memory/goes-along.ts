import type { ThreadTeam } from '../../shared/saved-teams.js';
import type { MessageRecord, ProfileRecord, ProviderId, ThreadRecord } from '../../shared/types.js';
import type { Repository } from '../db/repo.js';
import { readExtras } from '../orchestrator/run-extras.js';
import { describeJobs } from '../orchestrator/saved-team.js';
import { composeInstructions } from '../orchestrator/turn-instructions.js';
import { REMEMBER_PARAGRAPH, knownGoesAlong } from './block.js';

/**
 * The texts that go along with a question, built in one place: for the prompt of a turn, and for the page that shows the
 * owner word for word what goes along.
 */

export interface TurnToTell {
  runId: string;
  agentId: ProviderId;
  message: Pick<MessageRecord, 'kind'>;
  systemPrompt: string;
  adoptSources?: boolean;
  /** The lines that this agent gets, as `Memory.blockFor` writes them. */
  standing?: string;
  /** It may point at a sentence of the question that is worth remembering, and is told so at the very end. */
  mayPoint?: boolean;
}

/**
 * Puts what is remembered, what the owner's saved team says about jobs, and what is chosen from the library before the
 * prompt of the turn.
 */
export function instructionsFor(repo: Pick<Repository, 'getRun'>, turn: TurnToTell): string {
  const run = repo.getRun(turn.runId);
  const jobs = describeJobs(run?.configSnapshot.team as ThreadTeam | undefined, {
    agentId: turn.agentId,
    kind: turn.message.kind,
    mode: run?.mode ?? 'parallel',
    participants: run?.selectedAgents ?? [],
  });
  const systemPrompt = turn.mayPoint ? `${turn.systemPrompt}\n\n${REMEMBER_PARAGRAPH}` : turn.systemPrompt;
  return composeInstructions(jobs, systemPrompt, readExtras(run)?.texts, {
    kind: turn.message.kind,
    agent: turn.agentId,
    lastStep: turn.message.kind === 'relay_step' && turn.adoptSources === true,
    standing: turn.standing,
  });
}

/** "About you" and the notes about the project, as far as they go along in this conversation. `notesOf` makes texts of them. */
export function whatIsKnown(
  repo: Pick<Repository, 'getUserDefaultProfile' | 'getProfile'>,
  thread: ThreadRecord,
): { thread: ThreadRecord; userProfile: ProfileRecord | null; projectProfile: ProfileRecord | null } {
  const known = knownGoesAlong(thread);
  return {
    thread,
    userProfile: (known.owner ? repo.getUserDefaultProfile() : undefined) ?? null,
    projectProfile: (known.project && thread.profileId ? repo.getProfile(thread.profileId) : undefined) ?? null,
  };
}
