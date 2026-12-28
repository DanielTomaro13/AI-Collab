import { useState } from 'react';
import type { ProviderHealth } from '../../shared/types.js';
import type { WaitingMessage } from '../../shared/waiting.js';
import { describeWaiting } from '../lib/waiting.js';
import { ClockIcon, WarningIcon } from './Icons.js';

interface WaitingLineProps {
  waiting: WaitingMessage;
  providers: ProviderHealth[];
  /** Without the Mac nothing can be changed here. */
  readOnly: boolean;
  onChange: () => Promise<void>;
  onCancel: () => Promise<void>;
}

const countOf = (n: number, what: string) => (n === 0 ? '' : n === 1 ? `1 ${what}` : `${n} ${what}s`);

/** The message that waits in this conversation, or the reason why it was not sent. */
export function WaitingLine({ waiting, providers, readOnly, onChange, onCancel }: WaitingLineProps) {
  const [busy, setBusy] = useState(false);
  const run = (action: () => Promise<void>) => () => {
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  const { problem, pictures, files, text } = waiting;
  return (
    <section className={`waiting-line${problem ? ' is-unsent' : ''}`} aria-label="Message for later">
      <div className="waiting-line-text">
        <p className="waiting-line-title" role="status">
          {problem ? <WarningIcon size={16} /> : <ClockIcon size={16} />}
          <span>{problem ? `Not sent. ${problem}` : describeWaiting(waiting, providers)}</span>
        </p>
        <p className="waiting-line-preview">
          {[countOf(pictures, 'picture'), countOf(files, 'text file'), text.trim()].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="waiting-line-buttons">
        <button type="button" className="btn-secondary" disabled={busy || readOnly} onClick={run(onChange)}>
          {problem ? 'Put it back' : 'Change'}
        </button>
        <button type="button" className="btn-secondary" disabled={busy || readOnly} onClick={run(onCancel)}>
          {problem ? 'Remove' : 'Cancel'}
        </button>
      </div>
    </section>
  );
}
