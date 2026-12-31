import { chosenTexts } from '../../shared/library.js';
import type { GoesAlong } from '../../shared/memory.js';
import type { ProviderId, ThreadRecord } from '../../shared/types.js';
import { joinNames } from '../../shared/wording.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import { readChosenTexts } from '../db/chosen-texts.js';
import type { Repository } from '../db/repo.js';
import { notesOf, type ContextNote } from '../orchestrator/context-budget.js';
import { describeJobs } from '../orchestrator/saved-team.js';
import { composeInstructions } from '../orchestrator/turn-instructions.js';
import { whatIsKnown } from './goes-along.js';
import type { Memory } from './memory.js';

/** Before a question was asked: nothing is chosen in a new conversation. */
const NEW_CONVERSATION = { useUserProfile: true, profileId: null, briefMd: '', defaultQuality: 'fast', team: null } as Partial<ThreadRecord> as ThreadRecord;

/**
 * What one AI gets with the next question besides the question itself, the newest messages and the rules of the app: word
 * for word as it stands in the prompt, because the functions that write the prompt write it here as well. An AI in a small
 * room can get less of its notes, and then its answer says so.
 */
export function whatGoesAlong(
  { repo, adapters, memory, workspace }: {
    repo: Repository;
    adapters: Pick<AdapterRegistryLike, 'roomOf'>;
    memory: Memory;
    /** What this AI is told about its workspace in the conversation. Empty: it has none there. */
    workspace: string;
  },
  { agent, thread }: { agent: ProviderId; thread: ThreadRecord | null },
): GoesAlong {
  const here = thread ?? NEW_CONVERSATION;
  const room = adapters.roomOf(agent, here.defaultQuality) ?? undefined;
  const standing = memory.blockFor({ thread: here, agent, kind: 'reply', room });

  const { team } = here;
  const kind = team?.mode === 'collaborate' ? 'subtask' : 'reply';
  const job = team ? describeJobs(team, { agentId: agent, kind, mode: team.mode, participants: team.agents }) : '';
  const chosen = thread ? chosenTexts(readChosenTexts(repo.db, thread.id)) : [];

  const known = whatIsKnown(repo, here);
  const notes = notesOf({ ...known, latestSummary: thread ? repo.getLatestThreadSummary(thread.id) : null });
  const titles: Record<ContextNote['what'], string> = {
    user: 'About you',
    project: `Project notes: ${known.projectProfile?.name}`,
    brief: 'Room Brief',
    summary: 'Summary of the older messages',
  };

  const parts = [
    { title: 'The workspace', text: workspace },
    { title: 'Remembered', text: standing.text },
    { title: `Its job in the team “${team?.name}”`, text: job },
    {
      title: `From the Library: ${joinNames(chosen.map(({ name }) => name))}`,
      text: composeInstructions('', '', chosen, { kind: 'reply', agent }),
    },
    ...notes.map(({ what, text, fence }) => ({ title: titles[what], text: fence(text) })),
  ];
  return {
    parts: parts.filter(({ text }) => text !== ''),
    leftOut: standing.leftOut,
    ...(here.machine?.isOn && !here.machine.knowsYou ? { staysOut: true as const } : {}),
  };
}
