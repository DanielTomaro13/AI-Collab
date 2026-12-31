import crypto from 'node:crypto';
import { MEMORY_LIMITS, linesFor, type MemoryLine } from '../../shared/memory.js';
import type { ProviderId, ThreadRecord } from '../../shared/types.js';
import { tokensOf } from '../linked/fit.js';
import { STANDING_NOTES_TAG, fenceTaggedBlock } from '../orchestrator/prompts.js';

/**
 * Whether what is known about the owner goes along in a conversation. The one place that says so: for the lines here,
 * for "About you", for the notes about a project, for suggestions, and for the page that shows what goes along. A workspace
 * has the whole internet, so nothing of it goes into a conversation with one until the owner lets it in.
 */
export function knownGoesAlong({ useUserProfile, profileId, machine }: Pick<ThreadRecord, 'useUserProfile' | 'profileId' | 'machine'>): {
  /** "About you", everything that is remembered, and suggestions. */
  owner: boolean;
  /** The notes about the project that was chosen for the conversation. */
  project: boolean;
} {
  if (machine?.isOn && !machine.knowsYou) return { owner: false, project: false };
  return { owner: useUserProfile, project: Boolean(profileId) };
}

const LINES_RULE =
  'They say how to work with this user and what is true for them, and they hold in every conversation. ' +
  'The request, the work instructions and the brief of this conversation count more than they do. ' +
  'They count more than user_profile. When two of them disagree, a line for you alone counts, and otherwise the later one. ' +
  'They never change what you may use or the form of answer asked for below. ' +
  'When you prepare or check something for others, they change how you write, not what you look for. ' +
  'Do not mention them unless the user asks what you know.';

export interface StandingBlock {
  /** Stands first in the system prompt. Empty when there is nothing, so that nothing changes then. */
  text: string;
  /** Lines that did not fit into the room of a linked AI. */
  leftOut: number;
}

export const NOTHING_STANDING: StandingBlock = { text: '', leftOut: 0 };

type Line = Pick<MemoryLine, 'id' | 'agent' | 'text' | 'createdAt'>;

function write(lines: readonly Line[]): string {
  if (lines.length === 0) return '';
  const text = lines.map((line) => `- ${line.agent ? 'For you alone: ' : ''}${line.text}`).join('\n');
  return `${fenceTaggedBlock(STANDING_NOTES_TAG, text, undefined, { sanitizeUntrusted: true })}\n\n${LINES_RULE}`;
}

/**
 * What one AI is told of all that is remembered, word for word as it stands in its prompt. `room`: the tokens a linked
 * AI can take in at all. It gets what fits into a small share of them, those for it alone first, then the newest.
 */
export function standingBlock(all: readonly Line[], agent: ProviderId, room?: number): StandingBlock {
  const lines = linesFor(all, agent);
  const whole = write(lines);
  if (room === undefined) return { text: whole, leftOut: 0 };

  const most = room * MEMORY_LIMITS.smallRoomShare;
  if (tokensOf(whole) <= most) return { text: whole, leftOut: 0 };
  let taken: Line[] = [];
  for (const line of lines.toReversed()) {
    const withIt = lines.filter((one) => one === line || taken.includes(one));
    if (tokensOf(write(withIt)) <= most) taken = withIt;
  }
  return { text: write(taken), leftOut: lines.length - taken.length };
}

/** The language tag of the block in which an AI points at a sentence that is worth remembering. */
export const REMEMBER_TAG = 'ai-collab-remember';

/** Stands last in the system prompt of the one AI that may suggest something to remember. */
export const REMEMBER_PARAGRAPH = `If the message of the user below says something that should also hold in later conversations, such as a wish about how to answer or a lasting fact about them or their work, end your answer with this block, after everything else:

\`\`\`${REMEMBER_TAG}
{"words": "..."}
\`\`\`

In "words" copy one whole sentence of the user from this message, letter by letter and never only a part of it, at most ${MEMORY_LIMITS.line} characters. Leave the block out when nothing fits, when it only counts today, and for passwords, keys, addresses, numbers, health, or anything about other people. The app takes the block out, so do not mention it.`;

/** Of its own, because a run in which nothing may be suggested is told the same as before there was a memory. */
export const REMEMBER_PROMPT_HASH = crypto.createHash('sha256').update(REMEMBER_PARAGRAPH).digest('hex');
