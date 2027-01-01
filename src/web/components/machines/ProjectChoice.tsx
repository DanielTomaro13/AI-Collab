import { useEffect, useId, useRef, useState } from 'react';
import { allowChangesCommand, type AccessOverview, type ProjectSummary } from '../../../shared/access.js';
import type { ProjectHere, ProjectOffer } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import { groupNotCopied, REASON_WORDS } from '../../lib/changes.js';
import { plainLine } from '../../lib/machines.js';
import { ADD_FOLDER_COMMAND, countOut, formatBytes, isInside, sayCannot, sayNotIn, sayNotThere, sayOut, sayDotted, sayStaysOut, sayWhere, sayWithout } from '../../lib/projects.js';
import type { ProjectState } from '../../lib/use-project.js';
import { whatHappened } from '../../lib/use-workspaces.js';
import { formatCount } from '../../lib/work.js';
import { faceWords, whyNoYes } from '../../lib/yes.js';
import { SwitchRow } from '../Choices.js';
import { EditIcon, FolderIcon } from '../Icons.js';
import { SecondTap } from '../SecondTap.js';
import { Said } from '../WithCode.js';
import { ProjectOnMac } from './ProjectOnMac.js';

/** Whoever goes through the folders with the arrow keys does not want each of them read. */
const WAIT_MS = 300;
/** What was signed counts for at least five minutes from when the Mac gave the text for it. */
const FRESH_MS = 4 * 60_000;

interface ProjectChoiceProps {
  project: ProjectState;
  access: AccessOverview | null;
  /** Asked next, and kept out of the workspace only because they may not read files. */
  without: ProviderId[];
  /** Something is being written here with the workspace. */
  isAnswering: boolean;
  online: boolean;
  /** The sheet around it is open. */
  isShown: boolean;
  /** To the place where this device is set up for a yes. */
  onSetUpYes: () => void;
  onToast: (message: string) => void;
}

/** In "What agents can use here", while the workspace is on: which folder of the owner has a copy in it. */
export function ProjectChoice(props: ProjectChoiceProps) {
  const { project, access, without, online, isShown, onSetUpYes, onToast } = props;
  const { here } = project;
  const id = useId();
  const [asked, setAsked] = useState<ProjectSummary | null>(null);
  const [tookOut, setTookOut] = useState<string | null>(null);
  const [saidYes, setSaidYes] = useState(false);
  const outRef = useRef<HTMLParagraphElement | null>(null);
  const noneRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    // The button that was tapped is gone.
    if (tookOut) outRef.current?.focus();
  }, [tookOut]);
  const isChosen = here !== null && here.state !== 'out';
  /** Picked, and nobody has said yes to it. */
  const open = useRef<string | null>(null);
  open.current = asked && !isChosen ? asked.name : null;
  const isLeaving = useRef(false);
  const wasShown = useRef(isShown);
  useEffect(() => {
    if (wasShown.current && !isShown && open.current !== null && !isLeaving.current) onToast(sayNotIn(open.current));
    wasShown.current = isShown;
    if (isShown) isLeaving.current = false;
  }, [isShown, onToast]);
  const projects = access?.projects ?? [];
  const notThere = here && sayNotThere(without, here);
  return (
    <section className="machine-choice project-choice" aria-labelledby={id}>
      <h3 id={id} className="field-label">
        Project in the workspace
      </h3>
      <p className="option-card-desc">
        A copy goes into the workspace. Your folder stays as it is. Nothing gets back into it without your yes.
      </p>
      {isChosen ? (
        <Chosen {...props} here={here} isNew={saidYes} onOut={() => (setSaidYes(false), setTookOut(here.name))} />
      ) : (
        <>
          {tookOut && (
            <p ref={outRef} className="project-out" role="status" tabIndex={-1}>
              {sayOut(tookOut)}
            </p>
          )}
          {projects.length > 0 && (
            <div className="choice-list" role="radiogroup" aria-labelledby={id}>
              <label className="choice-row">
                <input ref={noneRef} type="radio" name="workspace-project" checked={!asked} onChange={() => setAsked(null)} />
                <span className="option-card-title">None</span>
              </label>
              {projects.map((one) => (
                <label key={one.id} className="choice-row">
                  <input
                    type="radio"
                    name="workspace-project"
                    checked={asked?.id === one.id}
                    disabled={!one.available || !online}
                    onChange={() => {
                      setTookOut(null);
                      setAsked(one);
                    }}
                  />
                  <FolderIcon size={18} />
                  <span className="choice-row-text">
                    <span className="option-card-title">{one.name}</span>
                    {!one.available && <span className="option-card-desc">Not found on the Mac any more.</span>}
                  </span>
                </label>
              ))}
            </div>
          )}
          {access && projects.length === 0 && (
            <p className="option-card-desc">
              No folders yet. Add one on the Mac: <code>{ADD_FOLDER_COMMAND}</code>
            </p>
          )}
          {asked && (
            <Offer
              key={asked.id}
              asked={asked}
              project={project}
              online={online}
              isShown={isShown}
              onSetUpYes={() => {
                isLeaving.current = true;
                onSetUpYes();
              }}
              onNo={() => {
                setAsked(null);
                // The button that was tapped is gone.
                noneRef.current?.focus();
              }}
              onDone={() => {
                setAsked(null);
                setSaidYes(true);
              }}
            />
          )}
        </>
      )}
      {notThere && <p className="notice-box">{notThere}</p>}
    </section>
  );
}

/** What would go in, and the yes for it. Until that nothing of the folder went anywhere. */
function Offer({ asked, project, online, isShown, onSetUpYes, onNo, onDone }: {
  asked: ProjectSummary;
  project: ProjectState;
  online: boolean;
  isShown: boolean;
  onSetUpYes: () => void;
  onNo: () => void;
  onDone: () => void;
}) {
  const id = useId();
  const [known, setKnown] = useState<{ offer: ProjectOffer; about: string; at: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [withMedia, setWithMedia] = useState(false);
  const [busy, setBusy] = useState(false);
  const [times, setTimes] = useState(0);
  const [mustSetUp, setMustSetUp] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const latest = useRef({ look: project.look, known });
  latest.current = { look: project.look, known };
  const offer = known?.offer ?? null;
  /** The text to sign is for one conversation, comes only for a device that is set up, and counts once. */
  const about = JSON.stringify([project.threadId, project.canSayYes, times]);
  const isOld = known !== null && known.about !== about;

  useEffect(() => {
    if (!isShown) return;
    let isHere = true;
    let timer: number | undefined;
    const lookIn = (ms: number) => {
      timer = window.setTimeout(() => {
        latest.current.look(asked.id).then(
          (next) => {
            if (!isHere) return;
            setKnown({ offer: next, about, at: Date.now() });
            lookIn(FRESH_MS);
          },
          (err: unknown) => {
            if (!isHere) return;
            // One that still counts stays, and it is looked at again with the next opening or tap.
            if (latest.current.known?.about === about) return;
            setKnown(null);
            setProblem(whatHappened(err));
          },
        );
      }, ms);
    };
    const before = latest.current.known;
    if (before?.about === about) lookIn(Math.max(0, before.at + FRESH_MS - Date.now()));
    else lookIn(before === null && times === 0 ? WAIT_MS : 0);
    return () => {
      isHere = false;
      window.clearTimeout(timer);
    };
  }, [asked.id, about, times, isShown]);
  const hasOffer = offer !== null;
  useEffect(() => {
    // Below several folders it would be out of sight, and the tap would seem to do nothing.
    if (hasOffer || mustSetUp) boxRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [hasOffer, mustSetUp]);

  const cannot = offer && sayCannot(offer);
  const isAsking = offer !== null && cannot === null;
  const canYes = project.canSayYes && offer?.challenges !== null && whyNoYes() === null;
  const say = () => {
    if (!offer) return;
    if (!canYes) return setMustSetUp(true);
    setBusy(true);
    setProblem(null);
    // At once: the device asks for a face or a finger only in the tap itself.
    void project.putIn(offer, withMedia).then((words) => {
      setBusy(false);
      if (words === null) return onDone();
      setProblem(words);
      // What was signed counts only once, and not for long.
      setTimes((n) => n + 1);
    });
  };

  return (
    <div ref={boxRef} className={isAsking ? 'project-offer is-asking' : 'project-offer'} role="group" aria-labelledby={id}>
      <p id={id} className={isAsking ? 'second-tap-question' : 'option-card-desc'} role="status">
        {offer ? (cannot ?? `Put a copy of “${offer.name}” in?`) : problem ? '' : `Looking at “${asked.name}”…`}
        {offer?.no === 'too_large' && (
          <>
            {' '}
            <code>{ADD_FOLDER_COMMAND}</code>
          </>
        )}
      </p>
      {offer?.no === 'nothing' && countOut(offer.leftOut) > 0 && <StaysOut offer={offer} />}
      {isAsking && (
        <>
          <p className="option-card-desc">
            {formatCount(offer.files, 'file')}, {formatBytes(offer.bytes)}. The workspace has the internet, so what is in the copy could leave.
          </p>
          <GoesAlong offer={offer} />
          <StaysOut offer={offer} />
          <p className="option-card-desc">The app finds common kinds of keys, not every one.</p>
          {offer.media.files > 0 && (
            <label className="choice-row">
              <input type="checkbox" checked={withMedia} disabled={busy} onChange={(e) => setWithMedia(e.target.checked)} />
              <span className="choice-row-text">
                <span className="option-card-title">
                  Pictures, fonts and sounds too: {formatCount(offer.media.files, 'file')}, {formatBytes(offer.media.bytes)}.
                </span>
                <span className="option-card-desc">The app cannot look inside those.</span>
              </span>
            </label>
          )}
          {offer.without.length > 0 && <p className="option-card-desc">{sayWithout(offer.without)}</p>}
        </>
      )}
      {problem && (
        <p className="changes-problem" role="alert">
          {problem}
        </p>
      )}
      {!offer && problem && (
        <div>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setProblem(null);
              setTimes((n) => n + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}
      {isAsking && mustSetUp && !canYes && (
        <div className="notice-box question-setup" role="status">
          <span>{whyNoYes() ?? 'First let this device say yes. It takes a minute at your Mac.'}</span>
          {whyNoYes() === null && (
            <button type="button" className="btn-secondary" onClick={onSetUpYes}>
              Set this device up
            </button>
          )}
        </div>
      )}
      {isAsking && (
        <div className="second-tap-buttons">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onNo}>
            Not now
          </button>
          <button type="button" className="btn-primary" disabled={busy || isOld || !online} onClick={say}>
            Yes, with {faceWords()}
          </button>
        </div>
      )}
    </div>
  );
}

/** What the owner does not see in the Finder and may not think of. */
function GoesAlong({ offer: { dotted } }: { offer: ProjectOffer }) {
  const [isOpen, setIsOpen] = useState(false);
  if (!dotted) return null;
  return (
    <div className="project-stays-out">
      <p className="option-card-desc">
        Goes along: <Said words={sayDotted(dotted)} />.
      </p>
      {dotted.files > 1 && (
        <button type="button" className="pill-btn" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>
          Show these
        </button>
      )}
      {isOpen && (
        <div className="changes-more">
          <ul>
            {dotted.some.map((path) => (
              <li key={path}>
                <bdi dir="ltr">{plainLine(path)}</bdi>
              </li>
            ))}
            {dotted.files > dotted.some.length && <li>and {(dotted.files - dotted.some.length).toLocaleString('en-US')} more</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

/** In one line, and on a tap every name with its reason. */
function StaysOut({ offer: { leftOut } }: { offer: ProjectOffer }) {
  const [isOpen, setIsOpen] = useState(false);
  const words = sayStaysOut(leftOut);
  if (!words) return null;
  return (
    <div className="project-stays-out">
      <p className="option-card-desc">
        Stays out: <Said words={words} />.
      </p>
      <button type="button" className="pill-btn" aria-expanded={isOpen} onClick={() => setIsOpen(!isOpen)}>
        Show them
      </button>
      {isOpen && (
        <div className="changes-more">
          {groupNotCopied(leftOut).map(({ why, count, paths }) => (
            <div key={why}>
              <p>
                <strong>{REASON_WORDS[why]}</strong>
              </p>
              <ul>
                {paths.map((path) => (
                  <li key={path}>
                    <bdi dir="ltr">{plainLine(path)}</bdi>
                  </li>
                ))}
                {count > paths.length && <li>{paths.length > 0 ? `and ${count - paths.length} more` : formatCount(count, 'file')}</li>}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** `isNew`: the owner has just said yes to it. */
function Chosen({ project, here, access, isAnswering, online, isNew, onOut }: ProjectChoiceProps & { here: ProjectHere; isNew: boolean; onOut: () => void }) {
  const [isAsking, setIsAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const takeOutRef = useRef<HTMLButtonElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!isNew) return;
    // The offer was much taller, so this can be out of sight, and the button that was tapped is gone.
    rowRef.current?.focus({ preventScroll: true });
    rowRef.current?.scrollIntoView?.({ block: 'start' });
  }, [isNew]);
  const folder = access?.projects.find(({ id }) => id === here.project);
  // Taken off the list on the Mac, it has nothing to suggest changes to.
  const isOpen = folder?.changes === true;
  const act = (what: () => Promise<string | null>, then?: () => void) => {
    setBusy(true);
    setProblem(null);
    void what().then((words) => {
      setBusy(false);
      setProblem(words);
      if (words === null) then?.();
    });
  };
  const takeOut = () => {
    setIsAsking(false);
    act(project.takeOut, onOut);
  };
  return (
    <>
      <div ref={rowRef} className="machine-not-here project-here" tabIndex={-1}>
        <FolderIcon size={18} />
        <span className="switch-row-text">
          <span className="option-card-title">{here.name}</span>
          <span className="option-card-desc" role="status">
            {sayWhere(here)}
          </span>
        </span>
        <span className="machine-buttons">
          {here.state === 'lost' && (
            <button type="button" className="pill-btn" disabled={!online || busy} onClick={() => act(() => project.change({ putAgain: true }))}>
              Put it in again
            </button>
          )}
          <button
            ref={takeOutRef}
            type="button"
            className="pill-btn"
            disabled={!online || busy || isAsking}
            // Nothing of it is there yet, so nothing can be lost by it.
            onClick={() => (isInside(here) || isAnswering ? setIsAsking(true) : takeOut())}
          >
            Take it out
          </button>
        </span>
      </div>
      {isAsking && (
        <SecondTap
          question={`Take “${here.name}” out?`}
          yes="Yes, take it out"
          danger
          onYes={takeOut}
          onNo={() => {
            setIsAsking(false);
            window.setTimeout(() => takeOutRef.current?.focus(), 0);
          }}
        >
          Changes that are only in the workspace are gone. Your folder on the Mac stays as it is.
          {project.hasMoments && ' The moments you can go back to still hold the copy. Start fresh deletes them too.'}
          {isAnswering && ' The answer that is being written stops.'}
        </SecondTap>
      )}
      {problem && (
        <p className="changes-problem" role="alert">
          {problem}
        </p>
      )}
      <ProjectOnMac here={here} online={online} onChange={project.change} />
      <SwitchRow
        title="Suggest file changes"
        hint={
          isOpen || !folder ? (
            'When an answer ends, you see every changed file and decide.'
          ) : (
            <>
              Allow it on the Mac first: <code>{allowChangesCommand(here.name)}</code>
            </>
          )
        }
        icon={<EditIcon size={20} />}
        checked={here.suggests && isOpen}
        disabled={!online || busy || !isOpen}
        onChange={(suggests) => act(() => project.change({ suggests }))}
      />
    </>
  );
}
