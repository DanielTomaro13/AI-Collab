import { useState } from 'react';
import type { AccessOverview } from '../../shared/access.js';
import type { MessageRecord, RunRecord } from '../../shared/types.js';
import { describeTryAgain } from '../lib/again.js';
import { RetryIcon } from './Icons.js';

interface TryAgainProps {
  run: RunRecord;
  messages: MessageRecord[];
  access?: AccessOverview | null;
  onTryAgain: (runId: string) => Promise<void>;
}

/** Below a run that several agents worked on and that ended before it was done. */
export function TryAgain({ run, messages, access, onTryAgain }: TryAgainProps) {
  const [asking, setAsking] = useState(false);
  return (
    <div className="try-again">
      <button
        type="button"
        className="btn-secondary"
        disabled={asking}
        onClick={() => {
          setAsking(true);
          void onTryAgain(run.id).finally(() => setAsking(false));
        }}
      >
        <RetryIcon size={16} />
        Try again
      </button>
      <span className="try-again-hint">{describeTryAgain(run, messages, access)}</span>
    </div>
  );
}
