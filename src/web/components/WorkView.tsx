import { memo, useContext, useMemo, useRef, useState } from 'react';
import type { MessageRecord, RunRecord, WorkItemRecord } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { gotPlace } from '../../shared/workload.js';
import { describeQueued, formatClock, isRunActive } from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import {
  agentsOfRun,
  buildRunSteps,
  buildTimeScale,
  describeRows,
  describeLength,
  describeWork,
  formatCount,
  formatSpan,
  goesOn,
  keepUnits,
  measureRun,
  type AgentAmount,
  type Measure,
  type WorkRow,
  type WorkStep,
} from '../lib/work.js';
import { ChevronIcon } from './Icons.js';
import type { FullscreenContent } from './MarkdownView.js';
import { NotesOfAnswers } from './MessageCard.js';
import { MeasureChoice, WorkAmounts } from './WorkAmounts.js';
import { WorkTimeline } from './WorkTimeline.js';

/** What the picture of a run is drawn from. It moves on with the clock while somebody works. */
export function useRunWork(run: RunRecord, messages: MessageRecord[], workItems?: WorkItemRecord[]) {
  const steps = useMemo(() => buildRunSteps(run, messages, workItems), [run, messages, workItems]);
  // A run that waits for the owner stands still.
  const live = run.status === 'running' || run.status === 'queued' || steps.some(goesOn);
  const clock = useNow(live);
  // The clocks of the phone and the Mac can differ by some seconds.
  const latest = Math.max(run.startedAt, ...steps.map((s) => s.end ?? s.start));
  const now = live ? Math.max(clock, latest) : latest;
  const scale = useMemo(
    () => buildTimeScale(steps, { start: run.startedAt, now, live }),
    [steps, run.startedAt, now, live],
  );
  const amounts = useMemo(() => measureRun(steps, agentsOfRun(run, steps), now), [run, steps, now]);
  return { steps, live, now, scale, amounts };
}

type RunWork = ReturnType<typeof useRunWork>;

interface RunWorkViewProps {
  run: RunRecord;
  work: RunWork;
  rows: WorkRow[];
  /** On a phone the amounts start closed, with their figures in one line. */
  compact?: boolean;
  inline?: boolean;
  onExpand: (item: FullscreenContent) => void;
}

/** Who did what and when, and beside it how much. */
export function RunWorkView({ run, work, rows, compact, inline, onExpand }: RunWorkViewProps) {
  const { steps, live, now, scale, amounts } = work;
  const [measure, setMeasure] = useState<Measure>('time');
  const [open, setOpen] = useState(!compact);

  return (
    <div className="work-view">
      <div className="work-view-columns">
        <WorkTimeline
          run={run}
          steps={steps}
          rows={rows}
          scale={scale}
          now={now}
          live={live}
          inline={inline}
          onOpen={(agentId, tapped) => {
            onExpand({
              kind: 'markdown',
              title: agentName(agentId),
              step: { runId: run.id, agentId, messageId: tapped?.id ?? null },
            });
          }}
        />
        <section className="work-how-much" aria-label="How much each did">
          {compact && (
            <button
              type="button"
              className="work-how-much-toggle"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              <span className="teamwork-drawer-text">
                <span className="option-card-title">How much each did</span>
                {!open && <span className="option-card-desc">{summarize(amounts, isRunActive(run.status))}</span>}
              </span>
              <ChevronIcon size={16} className="chevron" />
            </button>
          )}
          <div className={open ? 'work-how-much-body' : 'work-how-much-body closed'}>
            <h4 className="work-heading">How much</h4>
            <MeasureChoice value={measure} onChange={setMeasure} />
            <WorkAmounts amounts={amounts} measure={measure} />
            <StepTable run={run} steps={steps} now={now} />
          </div>
        </section>
      </div>
    </div>
  );
}

function summarize(amounts: readonly AgentAmount[], live: boolean): string {
  const active = amounts.filter((a) => a.workingMs > 0);
  if (active.length === 0) return live ? 'Nobody has started yet' : 'No time was measured';
  return active
    .map((a) => `${agentName(a.agentId)} ${formatSpan(a.workingMs)}`)
    // Breaks between two agents only
    .map((text) => text.replaceAll(' ', '\u00a0'))
    .join(' · ');
}

/** The time line again, in words and figures. */
function StepTable({
  run,
  steps,
  now,
}: {
  run: RunRecord;
  steps: WorkStep[];
  now: number;
}) {
  if (steps.length === 0) return null;
  const start = Math.min(run.startedAt, steps[0]!.start);
  return (
    <details className="fold">
      <summary>
        <span>Every step as a list</span>
        <ChevronIcon size={14} className="chevron" />
      </summary>
      <div className="fold-body">
        <table className="work-table">
          <thead>
            <tr>
              <th scope="col">Who and what</th>
              <th scope="col">Started</th>
              <th scope="col">Took</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((step) => (
              <tr key={step.id}>
                <td>
                  {agentName(step.agentId)}
                  <span className="option-card-desc">
                    {step.state === 'working'
                      ? 'Working now'
                      : step.state === 'queued'
                        ? describeQueued(step)
                        : describeWork([step], run.mode, steps)}
                    {step.words > 0 && `, ${formatCount(step.words, 'word')}`}
                  </span>
                </td>
                <td>{gotPlace(step.message) ? formatClock(step.start - start) : '–'}</td>
                <td>{step.state === 'queued' ? '–' : keepUnits(describeLength(step, now))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** The same list as before while nothing in it changed, so that views can skip their work. */
function useSameList<T>(list: T[]): T[] {
  const ref = useRef(list);
  const same =
    list.length === ref.current.length && list.every((item, i) => item === ref.current[i]);
  if (!same) ref.current = list;
  return ref.current;
}

interface RunPictureProps {
  run: RunRecord;
  messages: MessageRecord[];
  workItems?: WorkItemRecord[];
  onExpand: (item: FullscreenContent) => void;
}

/** The picture of a run that is over, for the places that tell how the answer came about. */
export function RunWorkSection({ run, messages, workItems, onExpand }: RunPictureProps) {
  const work = useRunWork(run, messages, workItems);
  const notes = useContext(NotesOfAnswers);
  if (work.steps.length === 0) return null;
  return (
    <section className="work-section" aria-label="Who did what">
      <h3 className="work-part-title">Who did what</h3>
      <RunWorkView
        run={run}
        work={work}
        rows={describeRows(run, work.steps, { ...work, notes })}
        onExpand={onExpand}
      />
    </section>
  );
}

type WorkStripProps = Omit<RunPictureProps, 'workItems'>;

/**
 * The picture for runs without a team: open while they work, one quiet line afterwards. It comes
 * after the answers, so closing it does not move what is being read.
 */
export function WorkStrip({ run, messages, onExpand }: WorkStripProps) {
  return <Strip run={run} messages={useSameList(messages)} onExpand={onExpand} />;
}

const Strip = memo(function Strip({ run, messages, onExpand }: WorkStripProps) {
  const work = useRunWork(run, messages);
  const notes = useContext(NotesOfAnswers);
  const active = isRunActive(run.status);
  const [choice, setChoice] = useState<boolean | null>(null);
  if (work.steps.length < 2 && work.amounts.length < 2) return null;
  const open = choice ?? active;

  return (
    <section className="work-strip" aria-label="Who did what">
      <button
        type="button"
        className="teamwork-drawer-btn work-strip-btn"
        aria-expanded={open}
        onClick={() => setChoice(!open)}
      >
        <span className="teamwork-drawer-text">
          <span className="option-card-title">{active ? 'Who is doing what' : 'Who did what'}</span>
          {!open && <span className="option-card-desc">{summarize(work.amounts, active)}</span>}
        </span>
        <ChevronIcon size={18} className="chevron" />
      </button>
      {open && (
        <RunWorkView
          run={run}
          work={work}
          rows={describeRows(run, work.steps, { ...work, notes })}
          compact={active}
          inline
          onExpand={onExpand}
        />
      )}
    </section>
  );
});
