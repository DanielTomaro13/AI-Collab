import type { ThreadSummary } from '../../../shared/types.js';
import type { ToolCallView } from '../../../shared/connections.js';

interface QuestionBarProps {
  /** Those with `waitingCalls` have a question for the owner. */
  threads: ThreadSummary[];
  activeThreadId: string | null;
  /** Of the open conversation. */
  calls: ToolCallView[];
  onOpenThread: (threadId: string) => void;
}

/** Above the message box of every conversation: somewhere an agent waits for the owner. */
export function QuestionBar(_props: QuestionBarProps) {
  return null;
}
