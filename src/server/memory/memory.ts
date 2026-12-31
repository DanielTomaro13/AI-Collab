import type { MessageKind, ProviderId, ThreadRecord } from '../../shared/types.js';
import { getsLines } from '../../shared/memory.js';
import { NOTHING_STANDING, knownGoesAlong, standingBlock, type StandingBlock } from './block.js';
import type { MemoryStore } from './store.js';

export interface TurnToRemindOf {
  thread: Pick<ThreadRecord, 'useUserProfile' | 'profileId'>;
  agent: ProviderId;
  kind: MessageKind;
  /** The tokens that a linked AI can take in at all. Missing for the four, who always get everything. */
  room?: number;
}

/** What the engine needs of the memory. */
export interface Memory {
  /** The lines for one turn. Read again for every turn, so that a line that was deleted is gone at once. */
  blockFor(turn: TurnToRemindOf): StandingBlock;
  /** Whether an AI may be asked now to point at something worth remembering: the owner allows it, and not too much waits. */
  maySuggest(): boolean;
  /**
   * An AI pointed at these words in the question of a run. True when they now wait for the owner, and the conversation
   * has to hear `memory.updated`.
   */
  suggest(found: { runId: string; words: string }): boolean;
}

/** Nothing is remembered: every prompt is the same as before there was a memory. */
export const NO_MEMORY: Memory = {
  blockFor: () => NOTHING_STANDING,
  maySuggest: () => false,
  suggest: () => false,
};

export function createMemory(store: MemoryStore): Memory {
  return {
    blockFor: ({ thread, agent, kind, room }) =>
      knownGoesAlong(thread).owner && getsLines(kind) ? standingBlock(store.lines(), agent, room) : NOTHING_STANDING,
    maySuggest: () => store.maySuggest(),
    suggest: () => false,
  };
}
