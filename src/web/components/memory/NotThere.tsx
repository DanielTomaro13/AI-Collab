import { useContext } from 'react';
import { MemoryHere } from '../../lib/ais-context.js';

/** Stands where the lines come, until the Mac has said what is remembered. Nothing is called empty that nobody knows. */
export function NotThere() {
  const { failed, online, refresh } = useContext(MemoryHere);
  if (!failed && online) return <p className="option-card-desc">Loading…</p>;
  return (
    <div className="settings-row" role="status">
      <span className="option-card-desc">
        {online ? 'Could not load what is remembered.' : 'Your Mac cannot be reached. This is shown again when it is back.'}
      </span>
      {online && (
        <button type="button" className="pill-btn" onClick={() => void refresh()}>
          Try again
        </button>
      )}
    </div>
  );
}
