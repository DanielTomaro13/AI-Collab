import { useContext, useEffect, useState, type ReactNode } from 'react';
import { FILES_STAY, GO_ON, isClosedOff, MACHINE_END_WORDS, type MachineAnswer, type MachineEnd, type MachinesOverview, type MadeFile } from '../../../shared/machines.js';
import type { MessageRecord } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { machinesApi } from '../../lib/api-machines.js';
import {
  describeSteps, describeWait, endOf, fileNameOf, formatMinutes, formatSize, goOnText, isWorthTrying, plainLine, stepEnd, stepTitle, tryItText, waysToOpen,
  whoCouldTry, whyStaysClosed,
} from '../../lib/machines.js';
import { NO_WAY_BACK } from '../../lib/moments.js';
import { hasChanged, isLost, mayWorkThere, sayTakenOut } from '../../lib/projects.js';
import { openMade } from '../../lib/open-made.js';
import { saveFile, saveFromAddress } from '../../lib/save-file.js';
import { WorkspaceHere, type WorkspaceHereState } from '../../lib/use-workspaces.js';
import { formatCount } from '../../lib/work.js';
import { AgentMark } from '../AgentMark.js';
import { ChevronIcon, FileIcon, RetryIcon, WorkspaceIcon } from '../Icons.js';
import { WithCode } from '../WithCode.js';
import { GoBackHere, TakenBack } from './GoBack.js';
import { ProjectNotes } from './ProjectFound.js';
import { StepList, useClock } from './Steps.js';
import { useAct } from './use-act.js';

/** What this answer did in the workspace. Undefined until the Mac has said it, and null when it had none. */
function useAnswer({ id, status }: MessageRecord): MachineAnswer | null | undefined {
  const { answers, load, online, backs, news } = useContext(WorkspaceHere);
  const wentBackAt = news?.wentBackAt;
  const isEmpty = news?.machine?.isEmpty;
  // Its finished files are there when the answer ends. After somebody went back, on this device or on another, it can be taken back,
  // and after Start fresh nobody can go back to it.
  useEffect(() => {
    if (online) void load(id);
  }, [id, status, load, online, backs, wentBackAt, isEmpty]);
  return answers[id];
}

const isOf = (message: MessageRecord, one: { runId?: string; messageId?: string; agent: string } | null | undefined): boolean =>
  one?.messageId === message.id || (one?.runId === message.runId && one?.agent === message.agentId);

/** A step this long is worth its own words. */
const LONG_MS = 60_000;

/**
 * While an answer is written: that it waits for the workspace, that it wakes up, or what it does there. `children` is what
 * stands there otherwise, and it stays wherever the workspace has nothing to say.
 */
export function WorkspaceLines({ message, words, children }: { message: MessageRecord; words: string; children: ReactNode }) {
  const here = useContext(WorkspaceHere);
  const answer = useAnswer(message);
  const { news, online, onOpen, onGoOnWithout, onToast } = here;
  const [goesOn, setGoesOn] = useState(false);
  const wait = news?.wait && isOf(message, news.wait) ? news.wait : null;
  const machine = news?.machine ?? null;
  const isWorking = machine?.state === 'working' && machine.work?.agent === message.agentId;
  const isWaking = machine?.state === 'waking' && !wait;
  const now = useClock(isWorking);

  if (wait) {
    const { behind } = wait;
    const isElsewhere = behind !== null && behind.threadId !== wait.threadId;
    return (
      <div className="machine-lines">
        <span className="streaming-indicator" role="status">
          <span>
            {describeWait({ machine, wait })?.replace(/\.$/, '')}
            {isElsewhere && (
              <>
                , in <em>{behind.title}</em>
              </>
            )}
            .
          </span>
        </span>
        <div className="machine-buttons">
          <button
            type="button"
            className="btn-secondary"
            disabled={!online || goesOn || !message.runId}
            onClick={() => {
              setGoesOn(true);
              void onGoOnWithout(message.runId!).then((problem) => {
                if (problem) onToast(problem);
                setGoesOn(false);
              });
            }}
          >
            Answer without it
          </button>
        </div>
      </div>
    );
  }
  if (isWaking) {
    return (
      <div className="streaming-indicator" role="status">
        <span className="streaming-dot" />
        <span>Waking up the workspace…</span>
      </div>
    );
  }
  if (!isWorking) return children;

  const steps = answer?.steps ?? [];
  const running = steps.filter(({ state }) => state === 'running').at(-1);
  const before = steps.filter((step) => step !== running);
  return (
    <div className="machine-lines">
      <div className="streaming-indicator">
        <span className="streaming-dot" />
        <span>In the workspace · {formatMinutes(now - machine.work!.since)}</span>
      </div>
      <span className="machine-why" role="status">
        {/* Before its first step something may go in, such as the copy of a project. The Mac says what. */}
        {running ? stepTitle(running) : (steps.length === 0 && plainLine(machine.work!.why)) || words}
      </span>
      {running && now - running.startedAt >= LONG_MS && <span className="option-card-desc">{stepEnd(running, now)}</span>}
      {before.length > 0 && (
        <details className="used-details">
          <summary>
            <span>{formatCount(before.length, 'step')} before this</span>
            <ChevronIcon size={14} className="chevron" />
          </summary>
          <StepList steps={before} now={now} />
        </details>
      )}
      <div className="machine-buttons">
        <button type="button" className="pill-btn" onClick={() => onOpen(machine.id)}>
          <WorkspaceIcon size={15} />
          Open the workspace
        </button>
      </div>
    </div>
  );
}

/** After these the next message goes on where the answer stopped. */
const GOES_ON: readonly MachineEnd[] = ['time', 'app', 'stopped'];

/** At another try after an answer that was stopped: what that one changed in the project was not taken back by it. */
export function StoppedBefore({ message }: { message: MessageRecord }) {
  const { triesAgain, news, answers, load, online, backs } = useContext(WorkspaceHere);
  const wentBackAt = news?.wentBackAt;
  const stopped = triesAgain?.messageId === message.id && news?.project?.state === 'in' ? triesAgain.stopped : null;
  // It may not be on screen any more, and then nobody has asked for its steps.
  useEffect(() => {
    if (stopped && online) void load(stopped);
  }, [stopped, load, online, backs, wentBackAt]);
  if (!stopped || answers[stopped]?.takenBackAt !== undefined || !hasChanged(answers[stopped]?.steps ?? [])) return null;
  return <p className="project-notes option-card-desc">What the stopped answer changed is still there.</p>;
}

/** Below an answer: what was made for the owner, and what was done for it. */
export function WorkspaceDone({ message }: { message: MessageRecord }) {
  const here = useContext(WorkspaceHere);
  const answer = useAnswer(message);
  if (answer === undefined) {
    return here.online ? null : <p className="used-line">In the workspace. What it did there needs your Mac.</p>;
  }
  if (answer === null) return null;
  const isTakenBack = answer.takenBackAt !== undefined;
  // An answer with an error says itself how it ended. What was taken back does not go on.
  const endedBy = message.status === 'error' || isTakenBack ? undefined : answer.endedBy;
  const notes = answer.project?.notes ?? [];
  if (answer.steps.length === 0 && answer.made.length === 0 && notes.length === 0 && !endedBy && !isTakenBack && !answer.back) return null;
  const { steps, made, sentBytes, back } = answer;
  const isNewest = here.tryAfter === message.id;
  // With the workspace still on, it was the project that was taken away.
  const isOut = endedBy === 'taken' && answer.project !== undefined && here.switched?.isOn === true && here.news?.project?.state !== 'in';
  const ready = here.ready.filter((one) => mayWorkThere(one, here.news?.project, here.access));
  const isEmpty = here.news?.machine?.isEmpty === true;
  const moreMade = isTakenBack || isEmpty ? 0 : (answer.moreMade ?? 0);
  // What it changed in a project went with the copy.
  const isGone = isTakenBack || isEmpty || (answer.project !== undefined && made.length === 0 && here.news?.project?.state !== 'in');
  const other = message.agentId && isNewest && !isGone && here.switched?.isOn && isWorthTrying(message, steps, made) ? whoCouldTry({ ...here, ready, agentId: message.agentId }) : null;
  return (
    <>
      <ProjectNotes notes={notes} />
      {made.length > 0 && (
        <section className="made-for-you" aria-label="Made for you">
          <h4>Made for you</h4>
          <ul className="plain-list">
            {made.map((file) => (
              <li key={file.id}>
                <Made file={file} here={here} isGone={(isTakenBack || isEmpty) && !file.isHere} />
              </li>
            ))}
          </ul>
          {moreMade > 0 && (
            <div className="machine-buttons">
              <span className="option-card-desc">{moreMade.toLocaleString('en')} more {moreMade === 1 ? 'is' : 'are'} only in the workspace.</span>
              {here.news?.machine && (
                <button type="button" className="pill-btn" onClick={() => here.onOpen(here.news!.machine!.id)}>
                  Open the workspace
                </button>
              )}
            </div>
          )}
        </section>
      )}
      {endedBy && (
        <div className="machine-buttons machine-over">
          <span>
            {isOut ? sayTakenOut(answer.project!) : <WithCode text={MACHINE_END_WORDS[endedBy]} />}
          </span>
          {isNewest && GOES_ON.includes(endedBy) && (
            <button type="button" className="btn-secondary" disabled={!here.online} onClick={() => here.onSay(goOnText(message.agentId))}>
              {GO_ON}
            </button>
          )}
        </div>
      )}
      {steps.length > 0 && (
        <details className="used-details machine-done">
          <summary>
            <WorkspaceIcon size={14} />
            <span>
              In the workspace: {describeSteps(steps)}
              {sentBytes !== null && sentBytes > 0 && ` · sent ${formatSize(sentBytes)}`}
            </span>
            <ChevronIcon size={14} className="chevron" />
          </summary>
          <StepList steps={steps} now={Date.now()} />
          {back && 'why' in back && !isTakenBack && <p className="option-card-desc">{NO_WAY_BACK[back.why]}</p>}
        </details>
      )}
      <TakenBack message={message} />
      <div className="machine-buttons machine-next">
        {other && (
          <button type="button" className="pill-btn" onClick={() => here.onPutInBox(tryItText(other, message.agentId!))}>
            <AgentMark agentId={other} size={20} />
            Let {agentName(other)} try it
          </button>
        )}
        {/* An answer with an error has it in its box, beside Retry. */}
        {message.status !== 'error' && <GoBackHere message={message} />}
      </div>
    </>
  );
}

/** `isGone`: it was only in the workspace, and that is as it was before, or empty. */
function Made({ file, here, isGone }: { file: MadeFile; here: WorkspaceHereState; isGone: boolean }) {
  const [busy, setBusy] = useState<'open' | 'save' | null>(null);
  const name = plainLine(file.name);
  const way = waysToOpen(file);
  const does = (what: 'open' | 'save', act: () => Promise<string | null>) => {
    setBusy(what);
    void act()
      .catch((err: unknown) => (err instanceof Error ? err.message : 'That did not work. Try again.'))
      .then((problem) => {
        setBusy(null);
        if (problem) here.onToast(problem);
      });
  };
  const save = async (): Promise<string | null> => {
    if (file.isHere) {
      await saveFile(await machinesApi.made(file.id, fileNameOf(file.name)));
      return null;
    }
    // It was too large for the Mac to keep a copy, so it comes straight out of the workspace.
    const { machine } = here.news ?? {};
    if (!machine) return 'This file is not there any more.';
    if (machine.state !== 'awake' && machine.state !== 'working') {
      const problem = await here.act(() => machinesApi.wake(machine.id));
      if (problem) return problem;
    }
    return saveFromAddress(machinesApi.fileUrl(machine.id, `results/${file.name}`), fileNameOf(file.name));
  };
  return (
    <div className="made-file">
      <FileIcon size={20} />
      <span className="row-text">
        <span className="option-card-title">{name}</span>
        <span className="option-card-desc">
          {formatSize(file.bytes)}
          {isGone ? '. This file is not there any more.' : !file.isHere && ', in the workspace'}
        </span>
      </span>
      {!isGone && (
        <span className="machine-buttons">
          {way && (
            <button
              type="button"
              className="btn-secondary"
              aria-label={`Open ${name}`}
              disabled={!here.online || busy !== null}
              onClick={() => does('open', async () => (here.onExpand(await openMade(file, way)), null))}
            >
              {busy === 'open' ? 'Opening…' : 'Open'}
            </button>
          )}
          <button type="button" className="btn-secondary" aria-label={`Save ${name}`} disabled={!here.online || busy !== null} onClick={() => does('save', save)}>
            {busy === 'save' ? (file.isHere ? 'Loading…' : 'One moment…') : 'Save'}
          </button>
        </span>
      )}
    </div>
  );
}

/** In the box of an answer whose workspace ended before it did: why, and the one thing that helps. */
export function WorkspaceEnded({ message, onRetry }: { message: MessageRecord; onRetry?: () => void }) {
  const here = useContext(WorkspaceHere);
  const { busy, run } = useAct(here.act, here.onToast);
  const [isAsking, setIsAsking] = useState(false);
  const asks = (what: () => Promise<void>) => {
    setIsAsking(true);
    void what().finally(() => setIsAsking(false));
  };
  const answer = here.answers[message.id];
  const steps = answer?.steps ?? [];
  const isTakenBack = answer?.takenBackAt !== undefined;
  const words = plainLine(message.errorDetail ?? '') || 'The workspace went away.';
  const why = answer?.endedBy ?? endOf(message.errorDetail);
  const { title, rest: more } = inTwo(words);
  const rest = isTakenBack && more === FILES_STAY ? '' : more;
  const name = message.agentId ? agentName(message.agentId) : 'The agent';
  const machineId = here.news?.machine?.id;
  const off = !here.online || busy !== null;
  // After going back it can be in there again.
  const isMissing = isLost(words) && here.news?.project?.state !== 'in';

  const again = (label = 'Retry') =>
    onRetry && (
      <button type="button" className="btn-secondary" disabled={busy !== null} onClick={onRetry}>
        <RetryIcon />
        {label}
      </button>
    );
  // Where the owner went back, there is nothing to go on with.
  const goOn = isTakenBack ? null : (
    <button type="button" className="btn-primary" disabled={off} onClick={() => here.onSay(goOnText(message.agentId))}>
      {GO_ON}
    </button>
  );
  const buttons: Record<NonNullable<typeof why> | 'other', ReactNode> = {
    time: goOn ?? again(),
    app: goOn ?? again(),
    stopped: (
      <>
        {goOn}
        {again()}
      </>
    ),
    taken: again('Try again without it'),
    away: onRetry && machineId ? (
      <button
        type="button"
        className="btn-primary"
        disabled={off}
        onClick={() => void run('again', () => machinesApi.stop(machineId)).then((worked) => (worked ? onRetry() : undefined))}
      >
        {busy ? 'Restarting…' : 'Restart it'}
      </button>
    ) : again(),
    // Made with rules from before an update. A look at the wall changes nothing about that.
    closed: words.includes('Start fresh') && machineId ? (
      <>
        <button type="button" className="btn-primary" disabled={off} onClick={() => here.onOpen(machineId)}>
          Open the workspace
        </button>
        {again()}
      </>
    ) : (
      <button
        type="button"
        className="btn-primary"
        disabled={off}
        onClick={() => {
          let next: MachinesOverview | null = null;
          void run('check', async () => (next = await machinesApi.check())).then((worked) => {
            if (!worked) return;
            const wall = next?.setup?.wall ?? null;
            if (isClosedOff(wall)) onRetry?.();
            else here.onToast((whyStaysClosed(next?.setup) ?? words).replaceAll('`', ''));
          });
        }}
      >
        {busy ? 'Checking…' : 'Check again'}
      </button>
    ),
    mac_full: again(),
    project: (
      <>
        {onRetry && here.project && isMissing && (
          <button
            type="button"
            className="btn-primary"
            disabled={off || isAsking}
            onClick={() => asks(async () => {
              const problem = await here.project!.change({ putAgain: true });
              if (problem) here.onToast(problem);
              else onRetry();
            })}
          >
            Put it in again
          </button>
        )}
        {message.runId && here.project && (
          <button
            type="button"
            className="btn-secondary"
            disabled={off || isAsking}
            onClick={() => asks(() => here.onAskWithoutProject(message.runId!))}
          >
            Ask without the project
          </button>
        )}
        {!isMissing && again()}
      </>
    ),
    all_full: (
      <>
        <button type="button" className="btn-primary" onClick={() => here.onOpen(null)}>
          Open the workspaces
        </button>
        {again()}
      </>
    ),
    other: again(),
  };
  return (
    <>
      <span className="error-box-title">
        <WithCode text={title} />
      </span>
      {(why === 'taken' || why === 'stopped') && steps.length > 0 && <span>{`${name} stopped at step ${steps.length}.`}</span>}
      {rest && (
        <span className="error-box-hint">
          <WithCode text={rest} />
        </span>
      )}
      <div className="error-box-actions">
        {buttons[why ?? 'other']}
        <WayBackInBox message={message} />
      </div>
    </>
  );
}

/** In the box of an answer that failed. The box is read out by itself when it changes, and here whoever taps is led through it. */
export function WayBackInBox({ message }: { message: MessageRecord }) {
  return (
    <div className="way-back-in-box" aria-live="off">
      <GoBackHere message={message} className="btn-secondary" />
    </div>
  );
}

/** The first sentence, and the rest. A command keeps its dots, and what stands after a colon belongs to its sentence. */
function inTwo(words: string): { title: string; rest: string } {
  const at = words.search(/\.\s/);
  return at < 0 ? { title: words, rest: '' } : { title: words.slice(0, at + 1), rest: words.slice(at + 2) };
}
