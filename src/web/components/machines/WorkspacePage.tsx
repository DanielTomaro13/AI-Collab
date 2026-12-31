import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { isClosedOff, MACHINE_LIMITS, MACHINES_COMMAND, wallMarks, type MachineDetail, type MachinesOverview } from '../../../shared/machines.js';
import type { ThreadRecord } from '../../../shared/types.js';
import { formatMoment } from '../../../shared/wording.js';
import { ApiClientError } from '../../lib/api.js';
import { machinesApi } from '../../lib/api-machines.js';
import {
  describeCheck, describeState, describeUnused, formatMinutes, formatSize, isOn, plainLine, plainOutput, stepEnd, stepTitle, whyStaysClosed,
} from '../../lib/machines.js';
import type { Act } from '../../lib/use-workspaces.js';
import { describeMoments, sayBaseTakes, sayDeleteToo, sayFreshToo, sayMomentsTake } from '../../lib/moments.js';
import { formatCount } from '../../lib/work.js';
import { CheckIcon, ChevronIcon, WarningIcon } from '../Icons.js';
import { SecondTap } from '../SecondTap.js';
import { WithCode } from '../WithCode.js';
import { MomentList } from './GoBack.js';
import { StepList } from './Steps.js';
import { useAct } from './use-act.js';

/** While something runs there its last lines are asked for again and again. */
const LOOK_MS = { awake: 2_500, asleep: 10_000 };
const GB = 1024 ** 3;

interface WorkspacePageProps {
  id: string;
  overview: MachinesOverview | null;
  online: boolean;
  /** It is the page on screen, and not one that lies behind it. */
  isShown: boolean;
  act: Act;
  onOpenFiles: (path: string) => void;
  onOpenThread: (threadId: string) => void;
  onThread: (thread: ThreadRecord) => void;
  /** It was deleted. */
  onGone: () => void;
  onToast: (message: string) => void;
}

type Asking = 'fresh' | 'delete';

/** One workspace: what goes on there now, what is in it, and everything that ends it. */
export function WorkspacePage({ id, overview, online, isShown, act, onOpenFiles, onOpenThread, onThread, onGone, onToast }: WorkspacePageProps) {
  const [detail, setDetail] = useState<MachineDetail | null>(null);
  const [problem, setProblem] = useState<'gone' | 'failed' | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const { busy, run } = useAct(act, onToast);
  const newest = useRef(0);
  const look = useCallback(async () => {
    const asked = (newest.current += 1);
    try {
      const next = await machinesApi.detail(id);
      if (newest.current !== asked) return;
      setDetail(next);
      setProblem(null);
    } catch (err) {
      if (newest.current === asked) setProblem(err instanceof ApiClientError && err.status === 404 ? 'gone' : 'failed');
    }
  }, [id]);
  const row = overview?.machines.find((one) => one.id === id);
  // The list is asked more often than this page while nothing goes on, and every act answers with it.
  const machine = detail && { ...detail, ...row };
  const state = machine?.state;
  const goesOn = state !== undefined && isOn(state);
  useEffect(() => {
    if (!online || !isShown || problem === 'gone') return;
    void look();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void look();
    }, goesOn ? LOOK_MS.awake : LOOK_MS.asleep);
    return () => {
      newest.current += 1;
      window.clearInterval(timer);
    };
  }, [look, online, isShown, goesOn, state, problem]);

  if (problem === 'gone') return <p className="option-card-desc">This workspace is not there any more.</p>;
  if (!machine) {
    if (!online) return <p className="option-card-desc">Needs your Mac.</p>;
    return problem ? (
      <div className="settings-row" role="status">
        <span className="option-card-desc">Could not load this workspace.</span>
        <button type="button" className="pill-btn" onClick={() => void look()}>
          Try again
        </button>
      </div>
    ) : (
      <p className="option-card-desc" role="status">
        Loading…
      </p>
    );
  }

  const now = Date.now();
  const { threadId, title, work, bytes, size, sentBytes, steps, usedAt, offersDelete, moments, project } = machine;
  const wall = overview?.setup?.wall ?? null;
  const areOn = overview?.setup?.isOn === true;
  const off = !online || busy !== null;
  const running = steps.find((step) => step.state === 'running');
  const lines = plainOutput(machine.lines);
  const most = size && size.diskGb * GB;
  const freshToo = sayFreshToo(machine);
  const deleteToo = sayDeleteToo(machine);
  const isFull = most !== null && bytes > most * 0.95;
  const change = (name: string, on: boolean) =>
    run(name, async () => {
      onThread(await (on ? machinesApi.switchOn(threadId) : machinesApi.switchOff(threadId)));
      void look();
    }, on ? 'The workspace is on in this conversation.' : 'The workspace is off. Everything in it stays.');

  return (
    <>
      <section className="settings-card machine-now" aria-label="Now">
        <div className="settings-row">
          <span className={state === 'working' ? 'ai-state working' : 'ai-state'} role="status">
            {goesOn && <span className={state === 'awake' ? 'machine-dot still' : 'machine-dot'} />}
            {describeState(machine)}
            {state === 'working' && work && ` · ${formatMinutes(now - work.since)}`}
          </span>
          {goesOn && (
            <button type="button" className="btn-danger" disabled={off} onClick={() => void run('stop', () => machinesApi.stop(id))}>
              {busy === 'stop' ? 'Stopping…' : state === 'awake' ? 'Let it sleep' : 'Stop'}
            </button>
          )}
          {state === 'away' && (
            <button
              type="button"
              className="btn-secondary"
              disabled={off}
              onClick={() =>
                void run('again', async () => {
                  await machinesApi.stop(id);
                  return machinesApi.wake(id);
                })
              }
            >
              {busy === 'again' ? 'Restarting…' : 'Restart it'}
            </button>
          )}
        </div>
        {state === 'working' && (running || work?.why) && (
          <span>
            {running ? stepTitle(running) : plainLine(work!.why)}
            {running && <span className="option-card-desc"> · {stepEnd(running, now)}</span>}
          </span>
        )}
        {state === 'awake' && <span className="option-card-desc">Nothing works there. It falls asleep by itself after 5 minutes.</span>}
        {state === 'asleep' && (
          <span className="option-card-desc">
            {whyStaysClosed(overview?.setup) ? 'It stays closed for now.' : 'It wakes up with the next question.'} Last used {formatMoment(usedAt, now)}.
          </span>
        )}
        {state === 'off' && (
          <span className="option-card-desc">
            {areOn ? 'It is switched off in its conversation. Everything in it stays.' : 'All workspaces are switched off. Everything in it stays.'}
          </span>
        )}
        {state === 'away' && <span className="option-card-desc">Your files are still there.</span>}
        {goesOn && lines && (
          <pre className="machine-text machine-out machine-last" aria-label="The last lines" tabIndex={0}>
            {lines}
          </pre>
        )}
      </section>

      {isFull && (
        <div className="notice-box" role="status">
          The workspace is full: {formatSize(bytes)} of {formatSize(most)}. The conversation can go on, but nothing new can be saved there.
        </div>
      )}
      {offersDelete && (
        <p className="notice-box" role="status">
          {describeUnused(machine, now)}. If you do not need it any more, delete it.
        </p>
      )}

      <section className="settings-card" aria-label="In it">
        <ul className="plain-list ai-rows">
          <li>
            <button type="button" className="ai-row" onClick={() => onOpenThread(threadId)}>
              <span className="ai-row-text">
                <span className="option-card-title">Its conversation</span>
                <span className="option-card-desc">{title}</span>
              </span>
              <ChevronIcon size={18} className="ai-row-go" />
            </button>
          </li>
          <li>
            <button type="button" className="ai-row" disabled={!online} onClick={() => onOpenFiles('')}>
              <span className="ai-row-text">
                <span className="option-card-title">Files</span>
                <span className="option-card-desc">{goesOn ? 'Everything in its folder' : 'To see them it has to be awake.'}</span>
              </span>
              <ChevronIcon size={18} className="ai-row-go" />
            </button>
          </li>
          <li>
            <Fold title="What was done here" line={steps.length > 0 ? formatCount(steps.length, 'step') : 'Nothing yet'}>
              {steps.length > 0 && <StepList steps={steps} now={now} />}
            </Fold>
          </li>
          {moments && (
            <li>
              <Fold title="Go back" line={describeMoments(moments, now)}>
                <MomentList machine={machine} moments={moments} now={now} isOff={busy !== null} after={look} />
                <span className="option-card-desc">
                  At most {MACHINE_LIMITS.statesKept} are kept, for at most {MACHINE_LIMITS.stateDays} days. If room runs out, the oldest goes first.
                </span>
                <span className="option-card-desc">If something in the workspace may have tricked an AI, do not go back. Start fresh.</span>
              </Fold>
            </li>
          )}
          {overview?.setup?.place !== 'pretend' && (
            <li>
              <Fold title={wall && isClosedOff(wall) ? 'Closed off' : 'What it can reach'} line={describeCheck(wall, now).replace(/^Closed off · c/, 'C')}>
                <Wall
                  overview={overview}
                  isBusy={busy === 'check'}
                  disabled={off}
                  isInUse={overview?.machines.some((one) => one.state === 'working' || one.state === 'waking') === true}
                  onCheck={() => void run('check', machinesApi.check)}
                />
              </Fold>
            </li>
          )}
        </ul>
      </section>

      <section className="settings-card" aria-label="On your Mac">
        <h3 className="card-heading">On your Mac</h3>
        <span>
          It takes {formatSize(bytes)}
          {size && `, and can grow to ${size.diskGb} GB`}.
        </span>
        {moments && moments.bytes > 0 && <span className="option-card-desc">{sayMomentsTake(moments.bytes)}</span>}
        {project && project.keptBytes > 0 && <span className="option-card-desc">{sayBaseTakes(project)}</span>}
        <span className="option-card-desc">Deleting files in it does not give your Mac the space back. Start fresh does.</span>
        <span className="option-card-desc">
          Sent out so far: {formatSize(sentBytes)}, counted on your Mac. An answer may work there for {MACHINE_LIMITS.answerMs / 60_000} minutes.
        </span>
      </section>

      {asking === 'fresh' ? (
        <SecondTap
          question="Start fresh?"
          yes="Start fresh"
          danger
          onYes={() => {
            setAsking(null);
            void run('fresh', () => machinesApi.fresh(id), 'The next question starts with an empty workspace.').then(look);
          }}
          onNo={() => setAsking(null)}
        >
          <p>
            Deletes everything in it, also all programs the AIs installed, and gives your Mac the space back. Your conversation and the files made
            for you stay.
          </p>
          {freshToo && <p>{freshToo}</p>}
        </SecondTap>
      ) : asking === 'delete' ? (
        <SecondTap
          question="Delete this workspace?"
          yes="Delete"
          danger
          onYes={() => {
            setAsking(null);
            void run('delete', () => machinesApi.remove(id), 'The workspace is deleted.').then((worked) => worked && onGone());
          }}
          onNo={() => setAsking(null)}
        >
          <p>
            Deletes everything in it, also all programs the AIs installed, and gives your Mac the space back. It is then off in this conversation.
            Your conversation and the files made for you stay.
          </p>
          {deleteToo && <p>{deleteToo}</p>}
        </SecondTap>
      ) : (
        <div className="machine-ends">
          {areOn && (
            <button type="button" className="btn-secondary" disabled={off} onClick={() => void change('switch', state === 'off')}>
              {busy === 'switch' ? 'One moment…' : state === 'off' ? 'Switch on' : 'Switch off'}
            </button>
          )}
          <button type="button" className="btn-secondary" disabled={off} onClick={() => setAsking('fresh')}>
            {busy === 'fresh' ? 'Deleting…' : 'Start fresh'}
          </button>
          <button type="button" className="btn-danger" disabled={off} onClick={() => setAsking('delete')}>
            {busy === 'delete' ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      )}
    </>
  );
}

function Fold({ title, line, children }: { title: string; line: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="machine-fold" onToggle={(e) => e.target === e.currentTarget && setOpen(e.currentTarget.open)}>
      <summary className="ai-row">
        <span className="ai-row-text">
          <span className="option-card-title">{title}</span>
          <span className="option-card-desc">{line}</span>
        </span>
        <ChevronIcon size={18} className="chevron" />
      </summary>
      {open && <div className="machine-fold-body">{children}</div>}
    </details>
  );
}

interface WallProps {
  overview: MachinesOverview | null;
  isBusy: boolean;
  disabled: boolean;
  /** An AI is at work in one of them. It would not get through while this is tried. */
  isInUse: boolean;
  onCheck: () => void;
}

function Wall({ overview, isBusy, disabled, isInUse, onCheck }: WallProps) {
  const wall = overview?.setup?.wall ?? null;
  const marks = wall ? wallMarks(wall, 'your Mac') : [];
  const why = wall && whyStaysClosed(overview?.setup);
  return (
    <>
      <span className="option-card-desc">
        {wall ? 'This was tried from inside a workspace on your Mac:' : <WithCode text={`Nobody has tried yet what it can reach. Do it on your Mac: \`${MACHINES_COMMAND}\``} />}
      </span>
      {wall && (
        <ul className="plain-list machine-wall">
          {marks.map(({ mark, words }) => (
            <li key={words} className={mark === 'bad' || mark === 'look' ? mark : undefined}>
              {mark === 'good' ? <CheckIcon size={16} /> : mark === 'none' ? <span className="machine-no-tick" /> : <WarningIcon size={16} />}
              <span>{words}</span>
            </li>
          ))}
        </ul>
      )}
      {why && !marks.some(({ words }) => words === why) && (
        <p className="notice-box">
          <WithCode text={why} />
        </p>
      )}
      <div>
        <button type="button" className="btn-secondary" disabled={disabled || isInUse} onClick={onCheck}>
          {isBusy ? 'Checking…' : 'Check again'}
        </button>
      </div>
      {isInUse && !isBusy && <span className="option-card-desc">This has to wait until nobody works in a workspace.</span>}
      <span className="option-card-desc">
        An AI has the internet there, and nobody asks you. So what you give it there could leave from there.
      </span>
    </>
  );
}
