import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { GoBack, MachineView, Moments } from '../../../shared/machines.js';
import type { MessageRecord } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import {
  sayBefore, sayWent, sayWentBack, sayWhen, TAKEN_BACK, wayBack, wayToUndo, whyNotNow, type Way,
} from '../../lib/moments.js';
import { WorkspaceHere, type WorkspaceHereState } from '../../lib/use-workspaces.js';
import { SecondTap } from '../SecondTap.js';

const keyOf = ({ to }: Way): string => ('undo' in to ? 'undo' : `to ${to.to}`);

interface GoingBack {
  /** What is asked once more now. */
  asks: string | null;
  /** What was tapped twice and goes on now. */
  goes: string | null;
  canTap: boolean;
  ask: (way: Way) => void;
  leave: () => void;
  go: (way: Way, again: boolean, at: HTMLElement | null) => void;
}

/** One at a time, and never without a second tap. `after`: what is on screen about it is asked for once more. */
function useGoBack(machine: Pick<MachineView, 'id' | 'state' | 'bytes'>, after: () => Promise<void>, isOff = false): GoingBack {
  const { online, onGoBack, onToast } = useContext(WorkspaceHere);
  const [asks, setAsks] = useState<string | null>(null);
  const [goes, setGoes] = useState<string | null>(null);
  return {
    asks, goes, canTap: online && !isOff && goes === null,
    ask: (way) => {
      const problem = whyNotNow(machine);
      if (problem) return onToast(problem);
      setAsks(keyOf(way));
      // What it says there changes with every later answer.
      void after();
    },
    leave: () => setAsks(null),
    go: (way, again, at) => {
      const to: GoBack = again && 'to' in way.to ? { ...way.to, again: true } : way.to;
      setAsks(null);
      setGoes(keyOf(way));
      void (async () => {
        const went = await onGoBack(machine.id, to);
        // Also when it was refused: this way may be gone.
        await after();
        // Drawn before the next line. Safari may otherwise draw only after a timer, when "Going back…" still has the keyboard.
        flushSync(() => setGoes(null));
        onToast(typeof went === 'string' ? went : sayWent(to, went));
        // The button is not there any more. Whoever went on elsewhere meanwhile stays there.
        if (document.activeElement !== null && document.activeElement !== document.body) return;
        (at?.querySelector<HTMLElement>('[data-after-back]') ?? at?.querySelector('summary'))?.focus({ preventScroll: true });
      })();
    },
  };
}

/** The button, then everything that has to be said before, then that it goes on. */
function OneWay({ way, back, label, name, className, isNext }: {
  way: Way;
  back: GoingBack;
  label: string;
  name?: string;
  className: string;
  /** After a tap on what stood here before, this is what the keyboard is on. */
  isNext?: true;
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const goesRef = useRef<HTMLSpanElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const key = keyOf(way);
  const isGoing = back.goes === key;
  useEffect(() => {
    if (isGoing) goesRef.current?.focus({ preventScroll: true });
  }, [isGoing]);
  const isAsked = !isGoing && back.asks === key;
  // The button to what is further down gives way meanwhile. Safari does not always notice with `:has()` that the box is gone.
  useLayoutEffect(() => {
    const feed = isAsked ? boxRef.current?.closest('.feed-container') : null;
    feed?.setAttribute('data-asks-back', '');
    return () => feed?.removeAttribute('data-asks-back');
  }, [isAsked]);
  if (isGoing) {
    return (
      <span ref={goesRef} className="going-back" role="status" tabIndex={-1}>
        Going back…
      </span>
    );
  }
  if (!isAsked) {
    return (
      <button ref={buttonRef} type="button" className={className} aria-label={name} data-after-back={isNext} disabled={!back.canTap} onClick={() => back.ask(way)}>
        {label}
      </button>
    );
  }
  const go = (again: boolean) => back.go(way, again, boxRef.current?.closest<HTMLElement>('details, [data-message-id]') ?? null);
  return (
    <div ref={boxRef} className="way-back">
      <SecondTap
        question={way.question}
        yes={way.yes}
        {...(way.canTryAgain ? { also: { yes: 'Go back and try again', onYes: () => go(true) } } : {})}
        onYes={() => go(false)}
        onNo={() => {
          back.leave();
          window.setTimeout(() => buttonRef.current?.focus(), 0);
        }}
      >
        {way.says.map((words) => (
          <p key={words}>{words}</p>
        ))}
      </SecondTap>
    </div>
  );
}

// In the conversation

/** The newest answer that worked in the workspace, once nothing is written any more. For older ones the page has a way back. */
const isNewest = ({ lastAnswers, answers }: WorkspaceHereState, id: string): boolean => lastAnswers.find((one) => answers[one]) === id;

/** Beside what else can be done with the newest answer. */
export function GoBackHere({ message, className }: { message: MessageRecord; className?: string }) {
  const here = useContext(WorkspaceHere);
  const machine = here.news?.machine;
  const answer = here.answers[message.id];
  if (!machine || !answer?.back || 'why' in answer.back || answer.takenBackAt !== undefined || !isNewest(here, message.id)) return null;
  const { canTryAgain, ...back } = answer.back;
  return <AtAnswer machine={machine} message={message} way={wayBack(message.id, back, canTryAgain)} label="Go back" className={className} />;
}

/** At every answer whose work is not there any more. Only at the newest of them it can be undone. */
export function TakenBack({ message }: { message: MessageRecord }) {
  const { news, answers } = useContext(WorkspaceHere);
  const answer = answers[message.id];
  if (answer?.takenBackAt === undefined) return null;
  return (
    <div className="machine-buttons taken-back">
      <p tabIndex={-1} data-after-back={answer.undo && news?.machine ? undefined : true}>
        {TAKEN_BACK}
      </p>
      {answer.undo && news?.machine && <AtAnswer machine={news.machine} message={message} way={wayToUndo(answer.undo)} label="Undo" />}
    </div>
  );
}

function AtAnswer({ machine, message, way, label, className = 'pill-btn' }: { machine: MachineView; message: MessageRecord; way: Way; label: string; className?: string }) {
  const { load } = useContext(WorkspaceHere);
  const back = useGoBack(machine, () => load(message.id));
  return <OneWay way={way} back={back} label={label} className={className} isNext />;
}

// On the page of the workspace

/** The newest first, each with the question before which it was so. */
export function MomentList({ machine, moments, now, isOff, after }: {
  machine: Pick<MachineView, 'id' | 'state' | 'bytes'>;
  moments: Moments;
  now: number;
  /** Something else goes on with this workspace. */
  isOff: boolean;
  after: () => Promise<void>;
}) {
  const back = useGoBack(machine, after, isOff);
  const { list, wentBackAt, undo } = moments;
  return (
    <>
      {list.length > 0 && (
        <ul className="plain-list moment-list">
          {list.map((moment) => {
            const { to, agent, at } = moment;
            const title = sayBefore(moment);
            return (
              <li key={to}>
                <span className="row-text">
                  <span className="option-card-title">{title}</span>
                  <span className="option-card-desc">
                    {agentName(agent)} · {sayWhen(at, now)}
                  </span>
                </span>
                {/* Several of them would sound the same. */}
                <OneWay way={wayBack(to, moment, false, now)} back={back} label="Go back" name={`Go back: ${title}`} className="btn-secondary" />
              </li>
            );
          })}
        </ul>
      )}
      {wentBackAt !== undefined && (
        <div className="machine-buttons">
          <p tabIndex={-1} data-after-back>
            {sayWentBack(wentBackAt, now)}
          </p>
          {undo && <OneWay way={wayToUndo(undo, now)} back={back} label="Undo" className="btn-secondary" />}
        </div>
      )}
    </>
  );
}
