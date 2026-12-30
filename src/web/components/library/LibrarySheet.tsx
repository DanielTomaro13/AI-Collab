import type { ReactNode } from 'react';
import type { LibraryEntry } from '../../../shared/library.js';
import type { SchedulesOverview } from '../../../shared/schedules.js';
import type { LibraryState } from '../../lib/use-library.js';
import type { LibrarySheetState } from '../../lib/use-library-sheet.js';

interface LibrarySheetProps {
  sheet: LibrarySheetState;
  library: LibraryState;
  schedules: SchedulesOverview | null;
  onUse: (entry: LibraryEntry) => void;
  /** Puts an example into the message box. */
  onPutInBox: (text: string) => void;
  onTeams: () => void;
  /** The tab "Connections". Without it there are no tabs. */
  connections?: ReactNode;
}

export function LibrarySheet(_props: LibrarySheetProps) {
  return null;
}
