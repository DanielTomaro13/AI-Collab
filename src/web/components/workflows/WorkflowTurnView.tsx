import type { MessageRecord, ProviderHealth, RunRecord } from '../../../shared/types.js';
import type { WorkflowView } from '../../../shared/workflows.js';
import type { WorkflowAct } from '../../lib/api-workflows.js';
import type { FullscreenContent } from '../MarkdownView.js';

interface WorkflowTurnViewProps {
  /** Null until it is loaded. The runs are there all the same. */
  view: WorkflowView | null;
  /** It stands above this block already. */
  question: MessageRecord | null;
  /** Everything that worked on it, the oldest first. */
  runs: RunRecord[];
  messages: MessageRecord[];
  providers: ProviderHealth[];
  onAct: (id: string, what: WorkflowAct) => Promise<void>;
  onExpand: (item: FullscreenContent) => void;
  onToggleStar: (messageId: string, starred: boolean) => void;
  onToast: (msg: string) => void;
}

/** One block for all parts of a workflow. */
export function WorkflowTurnView(_props: WorkflowTurnViewProps) {
  return null;
}
