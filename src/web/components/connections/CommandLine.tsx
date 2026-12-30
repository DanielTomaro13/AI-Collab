import { useState } from 'react';
import { CopyIcon } from '../Icons.js';

/** Something to type on the Mac, with a button that copies it. */
export function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="command-line">
      <code>{command}</code>
      <button
        type="button"
        className="btn-secondary"
        aria-label={`Copy ${command}`}
        onClick={() => void navigator.clipboard?.writeText(command).then(() => setCopied(true))}
      >
        <CopyIcon />
        <span role="status">{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  );
}
