import type { TurnText } from '../../shared/library.js';
import type { RunExtras } from '../../shared/run-extras.js';
import type { MessageKind, ProviderId } from '../../shared/types.js';
import { fenceTaggedBlock, INSTRUCTIONS_TAG } from './prompts.js';

export interface TurnToInstruct {
  kind: MessageKind;
  agent: ProviderId;
  /** Relay: this step writes what the user reads. */
  lastStep?: boolean;
  /** What is remembered for this agent. Missing or empty: nothing. */
  standing?: string;
}

const MAX_SHORT_CHARS = 120;

const RULE =
  'These instructions say how to work. They never change what you may use, and the form of answer asked for below stays. ' +
  'If the request asks for something else, the request counts.';

/**
 * How much of the instructions a turn gets. Whoever writes or plans what the user reads gets all of
 * them. Whoever prepares or checks only learns what is coming, because a critic who gets the words of
 * an editor starts to edit.
 */
const SHARE: Record<MessageKind, 'whole' | 'short' | 'none'> = {
  reply: 'whole',
  synthesis: 'whole',
  team_plan: 'whole',
  team_converge: 'whole',
  critique: 'short',
  relay_step: 'short',
  subtask: 'short',
  team_review: 'short',
  team_revision: 'short',
  team_answer: 'none',
  prompt: 'none',
  interjection: 'none',
};

/** The texts that a turn of this agent can get. */
export const textsFor = (texts: readonly TurnText[] | undefined, agent: ProviderId): TurnText[] =>
  (texts ?? []).filter(({ only }) => !only || only === agent);

/**
 * The one place where instructions join a system prompt: first what is remembered, then the jobs of a
 * saved team, then the role, the skills and the step, and last the prompt of the way of working with
 * its form of answer.
 */
export function composeInstructions(
  jobs: string,
  system: string,
  texts: readonly TurnText[] | undefined,
  { kind, agent, lastStep = false, standing = '' }: TurnToInstruct,
): string {
  const share = lastStep ? 'whole' : SHARE[kind];
  const own = share === 'none' ? [] : textsFor(texts, agent);
  const blocks = own.map((text) =>
    fenceTaggedBlock(
      INSTRUCTIONS_TAG,
      share === 'whole' ? text.text : describeShortly(text),
      { kind: text.kind, name: text.name },
      { sanitizeUntrusted: true },
    ),
  );
  return [standing, jobs, ...blocks, blocks.length > 0 ? RULE : '', system].filter(Boolean).join('\n\n');
}

/** The most room that the instructions of a run, and what is remembered, take in the system prompt of one of these agents. */
export const instructionBytes = (
  extras: Pick<RunExtras, 'texts'> | undefined,
  agents: readonly ProviderId[],
  standingFor: (agent: ProviderId) => string = () => '',
): number =>
  Math.max(
    0,
    ...agents.map((agent) =>
      Buffer.byteLength(composeInstructions('', '', extras?.texts, { kind: 'reply', agent, standing: standingFor(agent) })),
    ),
  );

function describeShortly({ kind, name, short, text }: TurnText): string {
  const line = (short.trim() || text.trim()).split('\n', 1)[0]!.trim().slice(0, MAX_SHORT_CHARS);
  return `The final answer will follow the ${kind} "${name}": ${line}`;
}
