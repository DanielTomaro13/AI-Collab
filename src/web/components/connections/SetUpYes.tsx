import { useId, useState } from 'react';
import { CONNECT_COMMAND } from '../../lib/connections.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import { faceWords, whyNoYes } from '../../lib/yes.js';

const DIGITS = 6;

interface SetUpYesProps {
  onSetUp: ConnectionsState['setUp'];
}

/** Lets this device say yes, with the number that the Mac shows, or says why that does not work here. */
export function SetUpYes({ onSetUp }: SetUpYesProps) {
  const id = useId();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const face = faceWords();
  const cannot = whyNoYes();
  if (cannot) return <p className="option-card-desc">{cannot}</p>;
  return (
    <form
      className="saying-yes"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setProblem(null);
        void onSetUp(code.replaceAll(/\D/g, ''))
          .then((why) => {
            setProblem(why);
            if (!why) setCode('');
          })
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={`${id}-code`} className="option-card-desc">
        Get a number on your Mac with <code>{CONNECT_COMMAND}</code>, under “Let a phone say yes”. Then enter it here.
      </label>
      <div className="saying-yes-row">
        <input
          id={`${id}-code`}
          className="field-input"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000 000"
          maxLength={DIGITS + 3}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <button type="submit" className="btn-primary" disabled={busy || code.replaceAll(/\D/g, '').length !== DIGITS}>
          {busy ? 'Setting up…' : /^\S+ ID$/.test(face) ? `Set up ${face}` : 'Set up'}
        </button>
      </div>
      {problem && (
        <p className="question-problem" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}
