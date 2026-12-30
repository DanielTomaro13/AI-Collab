import type { Wish } from '../../../shared/library.js';
import type { Cast } from '../../../shared/workflows.js';
import type { Chosen } from '../../lib/use-library.js';

interface ChosenLineProps {
  chosen: Chosen;
  /** Who does which step, when a workflow is chosen. */
  cast: Cast | null;
  /** What is switched on in this conversation. */
  has: (wish: Wish) => boolean;
  onSwitchOn: (wish: Wish) => void;
  onAbout: (id: string) => void;
  onKeep: (id: string) => void;
  onTakeOff: (id: string) => void;
}

/** Says above the message box what is chosen, and nothing when nothing is. */
export function ChosenLine(_props: ChosenLineProps) {
  return null;
}
