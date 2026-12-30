import type { LibraryCode } from '../../shared/library-words.js';
import type { AttachmentInput, ProviderId } from '../../shared/types.js';
import type { WorkflowPlan, WorkflowState, WorkflowView } from '../../shared/workflows.js';

/** `onlyFour`: it needs what no linked AI has, so none steps in. */
export type PlanToKeep = WorkflowPlan & { onlyFour?: boolean };

export interface WorkflowRunner {
  /** The id is chosen by the device, so the same one again gives the same workflow. */
  begin(id: string, threadId: string, plan: PlanToKeep, attachments?: AttachmentInput[]): WorkflowView;
  act(id: string, what: { do: 'stop' } | { do: 'from'; part: number; agent?: ProviderId }): WorkflowView;
  view(threadId: string): WorkflowView[];
  isBusy(threadId: string): boolean;
  /** `why` it did not get to its end, and how many answers were really `asked` for. */
  onEnd(listener: (id: string, state: WorkflowState, why: LibraryCode | null, asked: number) => void): void;
  start(): void;
  checkSoon(): void;
  stop(): void;
}
