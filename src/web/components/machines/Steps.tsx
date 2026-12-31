import { useEffect, useState } from 'react';
import type { MachineStep } from '../../../shared/machines.js';
import { plainOutput, stepEnd, stepTitle } from '../../lib/machines.js';

/** How often a line with a clock in it is written again. */
const TICK_MS = 10_000;

/** The time of now, again and again while something goes on. */
export function useClock(isOn: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isOn) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [isOn]);
  return now;
}

const isCommand = ({ tool }: MachineStep): boolean => tool === 'workspace_run';

/**
 * What was done in a workspace: in the words of the AI, and in each line that is opened the real command, how it ended and
 * the last lines. All of it is what the workspace says, and it is only ever text.
 */
export function StepList({ steps, now }: { steps: readonly MachineStep[]; now: number }) {
  return (
    <>
      <p className="option-card-desc">The words are of the AI, the rest is what the workspace reports.</p>
      <ol className="plain-list machine-steps">
        {steps.map((step) => (
          <li key={step.id}>
            <OneStep step={step} now={now} />
          </li>
        ))}
      </ol>
    </>
  );
}

function OneStep({ step, now }: { step: MachineStep; now: number }) {
  const [open, setOpen] = useState(false);
  const tail = plainOutput(step.tail);
  return (
    <details className={`machine-step ${step.state}`} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="machine-step-title">{stepTitle(step)}</span>
        <span className="option-card-desc">{stepEnd(step, now)}</span>
      </summary>
      {open && (
        <>
          <pre className="machine-text" aria-label={isCommand(step) ? 'The command' : 'The file'} tabIndex={0}>
            {plainOutput(step.command)}
          </pre>
          {tail ? (
            <pre className="machine-text machine-out" aria-label="The last lines" tabIndex={0}>
              {tail}
            </pre>
          ) : (
            isCommand(step) && step.endedAt !== null && <span className="option-card-desc">Nothing came out.</span>
          )}
        </>
      )}
    </details>
  );
}
