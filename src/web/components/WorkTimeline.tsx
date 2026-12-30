import { memo, type MouseEvent } from 'react';
import type { ProviderId, RunRecord } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { agentKey, formatClock, type TeamAgentLiveStatus } from '../lib/format.js';
import {
  barLabel,
  cssVars,
  endOf,
  formatSpan,
  listBegun,
  stackSteps,
  type TimeScale,
  type WorkRow,
  type WorkStep,
} from '../lib/work.js';
import { AgentMark } from './AgentMark.js';
import { ChevronIcon } from './Icons.js';

const STATUS_WORDS: Record<TeamAgentLiveStatus, string> = {
  queued: 'Next',
  waiting: 'Waiting',
  streaming: 'Working',
  done: 'Done',
  reassigned: 'Taking over',
  error: 'Failed',
  stopped: 'Stopped',
  free: 'Free',
};

interface WorkTimelineProps {
  run: RunRecord;
  steps: WorkStep[];
  rows: WorkRow[];
  scale: TimeScale;
  now: number;
  live: boolean;
  /** Puts what an agent does beside its name, for short sentences. */
  inline?: boolean;
  /** Without a step: whatever that agent does now or did last. */
  onOpen: (agentId: ProviderId, step: WorkStep | null) => void;
}

/** One line per agent, a bar for each thing it did. Where there is only a thin line it waited. */
export function WorkTimeline({
  run,
  steps,
  rows,
  scale,
  now,
  live,
  inline,
  onOpen,
}: WorkTimelineProps) {
  return (
    <div className={inline ? 'work-timeline inline' : 'work-timeline'}>
      <div className="team-agent-rows">
        {rows.map((row) => {
          const own = steps.filter((s) => s.agentId === row.agentId);
          const sentence = (
            <span className="team-agent-row-step">
              {row.text}
              {row.detail && <span className="team-agent-row-detail">{'\u00a0· '}{row.detail}</span>}
            </span>
          );
          return (
            <button
              key={row.agentId}
              type="button"
              className={`team-agent-row ${row.status ?? ''}`}
              data-agent={agentKey(row.agentId)}
              onClick={(e) => onOpen(row.agentId, findTappedStep(e, own))}
            >
              <span className="team-agent-row-head">
                <AgentMark agentId={row.agentId} size={24} />
                <span className="team-agent-row-title">
                  <span className="agent-name-tag">{agentName(row.agentId)}</span>
                  {row.role && <span className="option-card-desc">{row.role}</span>}
                  {inline && sentence}
                </span>
                {row.status && !inline && (
                  <span className={`team-status-pill ${row.status}`}>{STATUS_WORDS[row.status]}</span>
                )}
                {row.time && (
                  <span className="team-agent-row-time" aria-hidden="true">
                    {row.time}
                  </span>
                )}
                <ChevronIcon size={14} className="work-row-open" />
              </span>
              {!inline && sentence}
              <Lane run={run} steps={own} scale={scale} now={now} live={live} />
            </button>
          );
        })}
      </div>
      <Axis
        scale={scale}
        unfinished={listBegun(steps).some((s) => s.state === 'failed' || s.state === 'stopped')}
      />
    </div>
  );
}

/** The bar under the finger, or the one next to it: a short step is only a few pixels wide. */
function findTappedStep(e: MouseEvent<HTMLElement>, steps: WorkStep[]): WorkStep | null {
  const lane = (e.target as Element).closest('.work-lane');
  if (!lane) return null;
  const distance = (bar: Element) => {
    const { left, right, top, bottom } = bar.getBoundingClientRect();
    return (
      Math.max(left - e.clientX, e.clientX - right, 0) +
      Math.max(top - e.clientY, e.clientY - bottom, 0)
    );
  };
  const nearest = [...lane.querySelectorAll<HTMLElement>('[data-step]')]
    .map((bar) => ({ id: bar.dataset.step, away: distance(bar) }))
    .sort((a, b) => a.away - b.away)[0];
  return nearest && nearest.away <= 24 ? (steps.find((s) => s.id === nearest.id) ?? null) : null;
}

/** Decoration: the row's text and the list of steps say the same in words. */
const Lane = memo(function Lane({
  run,
  steps,
  scale,
  now,
  live,
}: Pick<WorkTimelineProps, 'run' | 'steps' | 'scale' | 'now' | 'live'>) {
  const lines = stackSteps(listBegun(steps), now);
  const until = live ? scale.at(now) : Math.max(0, ...steps.map((s) => scale.at(endOf(s, now))));
  return (
    <span className="work-lane" aria-hidden="true">
      {scale.ticks.map((tick) => (
        <span key={tick.ms} className="work-tick" style={cssVars({ at: tick.at })} />
      ))}
      {(lines.length > 0 ? lines : [[]]).map((line, i) => (
        <span key={i} className="work-line">
          {i === 0 && <span className="work-wait" style={cssVars({ from: 0, to: until })} />}
          {line.map((step) => {
            const label = barLabel(step, run.mode);
            return (
              <span
                key={step.id}
                data-step={step.id}
                className={`work-bar ${step.state}`}
                style={cssVars({ from: scale.at(step.start), to: scale.at(endOf(step, now)) })}
              >
                <span className={`work-bar-label ${sizeOf(label)}`}>
                  {label}
                </span>
              </span>
            );
          })}
        </span>
      ))}
    </span>
  );
});

/** How much room a label needs, for the rules in work.css that hide it on a bar that is too short. */
function sizeOf(label: string): string {
  if (label.length <= 4) return 'tiny';
  if (label.length <= 5) return 'short';
  return label.length <= 6 ? 'medium' : 'long';
}

function Axis({ scale, unfinished }: { scale: TimeScale; unfinished: boolean }) {
  const isFree = (at: number) => scale.pauses.every((pause) => Math.abs(pause.at - at) > 0.1);
  return (
    <>
      <div className="work-axis" aria-hidden="true">
        {scale.ticks.filter((tick) => isFree(tick.at)).map((tick) => (
          <span
            key={tick.ms}
            className={tick.at < 0.04 ? 'first' : tick.at > 0.93 ? 'last' : ''}
            style={cssVars({ at: tick.at })}
          >
            {formatClock(tick.ms)}
          </span>
        ))}
        {scale.pauses.map((pause) => (
          <span key={pause.at} className="work-pause" style={cssVars({ at: pause.at })}>
            //
          </span>
        ))}
      </div>
      <p className="work-note">
        Bar: working. Thin line: waiting. {unfinished && 'Empty bar: did not finish. '}Tap for more.
        {scale.pauses.length > 0 && (
          <>
            {' // stands for '}
            {scale.pauses.map((pause) => formatSpan(pause.ms)).join(' and ')} without work.
          </>
        )}
      </p>
    </>
  );
}
