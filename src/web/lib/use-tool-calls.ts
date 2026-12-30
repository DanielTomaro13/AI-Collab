import type { AnswerResult, ToolCallView } from '../../shared/connections.js';

/** What the owner taps under a question. `why` is an optional line for the agent. */
export type CallAnswer = { say: 'once' | 'always' } | { say: 'no'; why?: string };
/** Null: the owner did not go through with it. */
export type AnswerCall = (call: ToolCallView, answer: CallAnswer) => Promise<AnswerResult | null>;

export interface ToolCallsState {
  /** The steps in connections in the open conversation, the oldest first. */
  calls: ToolCallView[];
  /** After `tools.updated`. */
  reloadSoon: () => void;
  answer: AnswerCall;
}

const NONE: ToolCallsState = { calls: [], reloadSoon: () => {}, answer: async () => null };

/** Asks the Mac only where something in the conversation says that there are steps. */
export function useToolCalls(_threadId: string | null): ToolCallsState {
  return NONE;
}
