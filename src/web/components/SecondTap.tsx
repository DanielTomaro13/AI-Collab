import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

/** Two quick taps on the first button must not reach the second one. */
const TOO_SOON_MS = 600;

interface SecondTapProps {
  question: string;
  children?: ReactNode;
  /** Says what the tap does, not only yes. */
  yes: string;
  danger?: boolean;
  /** Another yes, which does more. */
  also?: { yes: string; onYes: () => void };
  onYes: () => void;
  onNo: () => void;
}

/** Asks once more, in words, before something happens to the files on the Mac. */
export function SecondTap({ question, children, yes, danger, also, onYes, onNo }: SecondTapProps) {
  const id = useId();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // Not on a button, so that a key that is still held down does not press it.
    boxRef.current?.focus();
    const timer = window.setTimeout(() => setReady(true), TOO_SOON_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div ref={boxRef} className="second-tap" role="group" aria-labelledby={id} aria-describedby={children ? `${id}-words` : undefined} tabIndex={-1}>
      <p id={id} className="second-tap-question">
        {question}
      </p>
      {children && (
        <div id={`${id}-words`} className="option-card-desc">
          {children}
        </div>
      )}
      <div className="second-tap-buttons">
        <button type="button" className="btn-secondary" onClick={onNo}>
          Not now
        </button>
        {also && (
          <button type="button" className="btn-secondary" disabled={!ready} onClick={also.onYes}>
            {also.yes}
          </button>
        )}
        <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} disabled={!ready} onClick={onYes}>
          {yes}
        </button>
      </div>
    </div>
  );
}
