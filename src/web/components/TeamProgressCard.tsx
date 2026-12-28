import type {
  MessageRecord,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import type { TeamQuestion } from '../../shared/workload.js';
import {
  AGENT_META,
  buildTeamAgentRows,
  deriveCollaboratePhase,
  formatClock,
  formatDurationMs,
  type TeamAgentLiveStatus,
  type TeamAgentRowModel,
} from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import { visibleText } from '../lib/readable.js';
import { describeTeamStep } from '../lib/team.js';
import { AgentMark } from './AgentMark.js';
import type { FullscreenContent } from './MarkdownView.js';

interface TeamProgressCardProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  questions?: TeamQuestion[];
  onExpand: (item: FullscreenContent) => void;
}

const STATUS_WORDS: Record<TeamAgentLiveStatus, string> = {
  queued: 'Next',
  waiting: 'Waiting',
  streaming: 'Working',
  done: 'Done',
  reassigned: 'Taking over',
  error: 'Failed',
};

export function TeamProgressCard({
  run,
  rounds,
  messages,
  workItems,
  questions,
  onExpand,
}: TeamProgressCardProps) {
  const now = useNow(true);
  const phase = deriveCollaboratePhase(run, rounds, messages, workItems);
  const step = describeTeamStep(run, rounds, messages, phase);
  const rows = buildTeamAgentRows({ run, messages, workItems, phase, questions });
  const headline = `Step ${step.number} of ${step.total}: ${step.label}`;

  return (
    <section className="team-progress-card" aria-label="Team progress">
      {/* Only the step is announced. The times and texts below change all the time. */}
      <span className="sr-only" role="status">
        {headline}
      </span>
      <header className="team-progress-head">
        <h3 className="team-progress-phase">{headline}</h3>
        <span className="team-progress-time" aria-hidden="true">
          {formatClock(now - run.startedAt)}
        </span>
      </header>

      <div className="team-progress-bar" aria-hidden="true">
        {Array.from({ length: step.total }, (_, i) => (
          <span
            key={i}
            className={i + 1 < step.number ? 'done' : i + 1 === step.number ? 'active' : ''}
          />
        ))}
      </div>

      <div className="team-agent-rows">
        {rows.map((row) => (
          <TeamAgentRow key={row.agentId} row={row} now={now} onExpand={onExpand} />
        ))}
      </div>
    </section>
  );
}

function TeamAgentRow({
  row,
  now,
  onExpand,
}: {
  row: TeamAgentRowModel;
  now: number;
  onExpand: (item: FullscreenContent) => void;
}) {
  const meta = AGENT_META[row.agentId];
  const working = row.status === 'streaming';
  const detail =
    row.activity ?? (row.wordCount > 0 ? `${row.wordCount} words so far` : working ? 'Thinking' : null);
  const time = working
    ? row.startedAt !== null && formatClock(now - row.startedAt)
    : row.tookMs !== null && formatDurationMs(row.tookMs);

  return (
    <button
      type="button"
      className={`team-agent-row ${row.status}`}
      onClick={() =>
        onExpand({
          kind: 'markdown',
          title: `${meta.name} · ${row.title}`,
          markdown: row.message ? visibleText(row.message) : '',
          messageId: row.message?.id,
        })
      }
    >
      <AgentMark agentId={row.agentId} />
      <span className="team-agent-row-main">
        <span className="team-agent-row-title">
          <span className="agent-name-tag">{meta.name}</span>
          <span className="option-card-desc">{row.roleLabel}</span>
        </span>
        <span className="team-agent-row-step">{row.step}</span>
        {detail && <span className="team-agent-row-snippet">{detail}</span>}
      </span>
      <span className="team-agent-row-side">
        <span className={`team-status-pill ${row.status}`}>{STATUS_WORDS[row.status]}</span>
        {time && (
          <span className="team-agent-row-time" aria-hidden="true">
            {time}
          </span>
        )}
      </span>
    </button>
  );
}
