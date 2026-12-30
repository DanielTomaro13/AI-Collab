import type { LibraryEntry } from '../../../shared/library.js';

interface ReadyCardsProps {
  entries: LibraryEntry[];
  onUse: (entry: LibraryEntry) => void;
  onSeeAll: () => void;
  onOtherWays: () => void;
}

/** "Ready to go" in an empty conversation. It is only drawn when there are entries. */
export function ReadyCards(_props: ReadyCardsProps) {
  return null;
}
