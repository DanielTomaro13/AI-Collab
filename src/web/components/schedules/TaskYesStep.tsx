import { useEffect, useId, useRef, useState } from 'react';
import type { TaskYes } from '../../../shared/connections.js';
import { REST_IS_LEFT_OUT, sayMixing, sayUses } from '../../lib/task-connections.js';
import type { ConnectionsState } from '../../lib/use-connections.js';
import { faceWords } from '../../lib/yes.js';
import { SetUpYes } from '../connections/SetUpYes.js';
import { PlugIcon } from '../Icons.js';

/** A second tap on the button that stood here before must not say yes. */
const TOO_SOON_MS = 600;

interface TaskYesStepProps {
  title: string;
  yes: TaskYes;
  /** What the yes does: "Yes, switch it on". */
  label: string;
  /** It is done once and stays off. */
  isTry: boolean;
  /** Why the last yes did not count. */
  problem: string | null;
  saving: boolean;
  /** With what this device signs. Null: not known yet. */
  credentialId: string | null;
  onSetUp: ConnectionsState['setUp'];
  onBack: () => void;
  onYes: () => void;
}

/** What a task may do in connections while nobody is there, as the Mac says it, and the yes to exactly that. */
export function TaskYesStep({ title, yes, label, isTry, problem, saving, credentialId, onSetUp, onBack, onYes }: TaskYesStepProps) {
  const id = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const [isEarly, setIsEarly] = useState(true);
  const canSay = yes.challenge !== null;
  useEffect(() => {
    // After the device was set up further down, everything is in view again from its beginning.
    headingRef.current?.focus();
    setIsEarly(true);
    const timer = window.setTimeout(() => setIsEarly(false), TOO_SOON_MS);
    return () => window.clearTimeout(timer);
  }, [canSay]);
  const mixing = sayMixing(yes);
  return (
    <>
      <div className="sheet-body task-yes" role="group" aria-labelledby={id} inert={saving}>
        <h3 ref={headingRef} id={id} tabIndex={-1} className="card-heading">
          Is this all right without you?
        </h3>
        <p>
          Nobody asks you when “{title}” runs. With your yes it may do this {isTry ? 'whenever you try it' : 'each time'}, and nothing else in your
          connections:
        </p>
        <ul className="plain-list task-yes-uses">
          {yes.uses.map((use) => (
            <li key={use.name} className="settings-card">
              <h4 className="task-yes-name">
                <PlugIcon size={18} />
                <bdi>{use.name}</bdi>
              </h4>
              {sayUses(use).map((line) => (
                <p key={line}>{line}</p>
              ))}
            </li>
          ))}
        </ul>
        {mixing && <p className="notice-box">{mixing}</p>}
        <p className="option-card-desc">{REST_IS_LEFT_OUT}</p>
        {canSay ? (
          <p className="option-card-desc">You say yes with {faceWords()}.</p>
        ) : (
          <section className="settings-card" aria-label="Saying yes on this device">
            <p>This device cannot say yes yet. Setting it up takes a minute at your Mac. What you chose here stays.</p>
            <SetUpYes onSetUp={onSetUp} />
          </section>
        )}
      </div>
      <div className="sheet-footer">
        {problem && (
          <p className="attachment-warning team-problem" role="alert">
            {problem}
          </p>
        )}
        <button type="button" className="btn-secondary" disabled={saving} onClick={onBack}>
          Back
        </button>
        {canSay && (
          <button type="button" className="btn-primary" disabled={saving || isEarly || !credentialId} onClick={onYes}>
            {saving ? 'One moment…' : label}
          </button>
        )}
      </div>
    </>
  );
}
