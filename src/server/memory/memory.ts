import { PROVIDER_IDS, type MessageKind, type ProviderId, type ThreadRecord } from '../../shared/types.js';
import { addressedTo, getsLines } from '../../shared/memory.js';
import type { AdapterRegistryLike } from '../adapters/types.js';
import type { Logger } from '../logger.js';
import { acceptWords, type NotAccepted } from './accept.js';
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

/** Whom a sentence can be for: "Grok, always keep it short." */
type WhoIsThere = Pick<AdapterRegistryLike, 'ids' | 'linkedMentions'>;
const THE_FOUR: WhoIsThere = { ids: () => [...PROVIDER_IDS], linkedMentions: () => [] };

type WhyNot = NotAccepted | 'gone' | 'not_typed' | 'left_out_here' | 'known_or_too_many';

export function createMemory(store: MemoryStore, there: WhoIsThere = THE_FOUR, logger?: Pick<Logger, 'info'>): Memory {
  /** Null: it waits for the owner now. */
  function suggest(runId: string, words: string): WhyNot | null {
    const question = store.questionOf(runId);
    if (!question) return 'gone';
    if (!question.typed) return 'not_typed';
    if (!knownGoesAlong(question.thread).owner) return 'left_out_here';
    const { text, why } = acceptWords(words, question.text);
    if (why) return why;
    const { threadId, messageId } = question;
    const agent = addressedTo(text, there.ids(), there.linkedMentions());
    return store.addSuggestion({ runId, threadId, messageId, agent, text }) ? null : 'known_or_too_many';
  }

  return {
    blockFor: ({ thread, agent, kind, room }) =>
      knownGoesAlong(thread).owner && getsLines(kind) ? standingBlock(store.lines(), agent, room) : NOTHING_STANDING,
    maySuggest: () => store.maySuggest(),
    suggest: ({ runId, words }) => {
      const why = suggest(runId, words);
      if (why) logger?.info('memory_nothing_suggested', { runId, why });
      return why === null;
    },
  };
}
