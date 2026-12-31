import { useState } from 'react';
import type { ChangeProject, ProjectHere } from '../../../shared/machines.js';
import { BROUGHT_LATER, sayBoth, sayOnMac, sayTaken, textOf } from '../../lib/projects.js';
import { SecondTap } from '../SecondTap.js';
import { Said } from '../WithCode.js';

interface ProjectOnMacProps {
  here: ProjectHere;
  online: boolean;
  /** Resolves to what went wrong, or null. */
  onChange: (body: ChangeProject) => Promise<string | null>;
  /** Above the message box there is little room, so all but the first file stand in the sheet, and this opens it. */
  onMore?: () => void;
}

/**
 * What has changed on the Mac since the copy went in. Nothing of it goes into the workspace by itself: a tap says that it goes
 * in with the next question, and it can be taken back until then.
 */
export function ProjectOnMac({ here, online, onChange, onMore }: ProjectOnMacProps) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  if (here.state !== 'in') return null;
  const { changed = 0, both = [] } = here.onMac ?? {};
  const { bring = false, over = [] } = here.wish ?? {};
  // Those that were changed on both sides stay as they are, so there may be nothing else to bring in.
  const canBring = bring || changed > both.length;
  const files = [...both, ...over.filter((path) => !both.includes(path))];
  if (!canBring && files.length === 0) return null;
  const shown = onMore ? files.slice(0, 1) : files;
  const change = (body: ChangeProject) => {
    setBusy(true);
    setAsking(null);
    setProblem(null);
    void onChange(body).then((words) => {
      setBusy(false);
      setProblem(words);
    });
  };
  const off = busy || !online;
  return (
    <section className="project-on-mac" aria-label={`“${here.name}” on your Mac`}>
      {canBring && (
        <div className="project-line">
          <p role="status">{bring ? BROUGHT_LATER : sayOnMac(changed)}</p>
          <button type="button" className="pill-btn" disabled={off} onClick={() => change({ bring: !bring })}>
            {bring ? 'Not after all' : 'Bring them in'}
          </button>
        </div>
      )}
      {shown.map((path) => {
        const isTaken = over.includes(path);
        const words = isTaken ? sayTaken(path) : sayBoth(path);
        const more = files.length - shown.length;
        return asking === path ? (
          <SecondTap
            key={path}
            question="What the AI changed in it is gone. Take it?"
            yes="Yes, take it"
            danger
            onYes={() => change({ over: [...over, path] })}
            onNo={() => setAsking(null)}
          >
            <Said words={words} />
          </SecondTap>
        ) : (
          <div key={path} className="project-line">
            <p>
              <Said words={words} />
            </p>
            <span className="machine-buttons">
              <button
                type="button"
                className="pill-btn"
                // Several of them would sound the same.
                aria-label={isTaken ? `Not after all: ${textOf([{ code: path }])}` : `Take the one from the Mac: ${textOf([{ code: path }])}`}
                disabled={off}
                onClick={() => (isTaken ? change({ over: over.filter((one) => one !== path) }) : setAsking(path))}
              >
                {isTaken ? 'Not after all' : 'Take the one from the Mac'}
              </button>
              {more > 0 && (
                <button type="button" className="pill-btn" onClick={onMore}>
                  and {more} more
                </button>
              )}
            </span>
          </div>
        );
      })}
      {problem && (
        <p className="changes-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
