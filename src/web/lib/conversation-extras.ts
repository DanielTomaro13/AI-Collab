import type { ChosenView } from '../../shared/library.js';
import type { ScheduleView } from '../../shared/schedules.js';
import type { WorkflowView } from '../../shared/workflows.js';

/** What of the library, of workflows and of scheduled tasks belongs to a conversation. */
export interface ConversationExtras {
  /** The role and the skills that stay on here. */
  library: ChosenView;
  workflows: WorkflowView[];
  /** The scheduled task whose results come here. */
  task: ScheduleView | null;
}

export const NO_EXTRAS: ConversationExtras = { library: { role: null, skills: [] }, workflows: [], task: null };

/** A Mac with an older version, or an older copy on this device, says nothing of them. */
export const extrasOf = (from: Partial<ConversationExtras> | undefined): ConversationExtras => ({
  library: from?.library ?? NO_EXTRAS.library,
  workflows: from?.workflows ?? NO_EXTRAS.workflows,
  task: from?.task ?? null,
});
