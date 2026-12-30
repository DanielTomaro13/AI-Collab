import type { AccessOverview } from '../../../shared/access.js';
import type { LibraryEntry } from '../../../shared/library.js';
import type { ScheduleView } from '../../../shared/schedules.js';
import type { ProviderHealth } from '../../../shared/types.js';

/** What the sheet begins with: something from the library, a task to change, or a question of the owner. */
export interface EditedSchedule {
  entry?: LibraryEntry;
  task?: ScheduleView;
  question?: string;
}

interface ScheduleSheetProps extends EditedSchedule {
  open: boolean;
  access: AccessOverview | null;
  providers: ProviderHealth[];
  /** Opens the conversation of the task. */
  onOpenThread: (threadId: string) => void;
  onSaved: () => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function ScheduleSheet(_props: ScheduleSheetProps) {
  return null;
}
