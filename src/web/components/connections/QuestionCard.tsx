import type { ToolCallView } from '../../../shared/connections.js';
import type { AnswerCall } from '../../lib/use-tool-calls.js';

interface QuestionCardProps {
  /** Every step of this turn in a connection, the oldest first. */
  calls: ToolCallView[];
  /** False while nothing can be answered. */
  online: boolean;
  onAnswer: AnswerCall;
}

/** Under an answer that waits: what the agent wants to do, for the owner to allow or refuse. */
export function QuestionCard(_props: QuestionCardProps) {
  return null;
}
