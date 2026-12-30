import { useContext } from 'react';
import type {
  MessageRecord,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import { waitedMs, type TeamQuestion } from '../../shared/workload.js';
import {
  buildTeamAgentRows,
  deriveCollaboratePhase,
  formatClock,
  type TeamAgentRowModel,
} from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import { stageWords, type AnswerNotes } from '../lib/linked.js';
import { describeJob } from '../lib/saved-teams.js';
import { describeTeamStep } from '../lib/team.js';
import { describeLater, describeProgress, findOngoing, formatSpan, type WorkRow } from '../lib/work.js';
import type { FullscreenContent } from './MarkdownView.js';
import { NotesOfAnswers } from './MessageCard.js';
import { RunWorkView, useRunWork } from './WorkView.js';

interface TeamProgressCardProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  questions?: TeamQuestion[];
  onExpand: (item: FullscreenContent) => void;
}

export function TeamProgressCard({
  run,
  rounds,
  messages,
  workItems,
  questions,
  onExpand,
}: TeamProgressCardProps) {
  const now = useNow(true);
  const work = useRunWork(run, messages, workItems);
  const notes = useContext(NotesOfAnswers);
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

      <RunWorkView
        run={run}
        work={work}
        rows={rows.map((row) => toWorkRow(run, row, now, work, notes))}
        compact
        onExpand={onExpand}
      />
    </section>
  );
}

/** The clock of what an agent does now; when it is through with something, all its time so far. */
function toWorkRow(run: RunRecord, row: TeamAgentRowModel, now: number, { steps, amounts }: ReturnType<typeof useRunWork>, notes: AnswerNotes): WorkRow {
  const working = row.status === 'streaming';
  const step = findOngoing(steps.filter((s) => s.agentId === row.agentId));
  const stage = step && !step.words ? notes[step.id]?.stage : undefined;
  const workingMs = amounts.find((a) => a.agentId === row.agentId)?.workingMs ?? 0;
  const job = describeJob(run, row.agentId);
  return {
    agentId: row.agentId,
    role: job && row.roleLabel === 'Lead' ? `Lead · ${job}` : (job ?? row.roleLabel),
    status: row.status,
    text: row.step,
    detail:
      [step && stage ? stageWords(stage, step.message.kind) : row.activity ?? (working ? describeProgress(row.wordCount) : null), describeLater(row.later)]
        .filter(Boolean)
        .join(' · ') || null,
    time:
      working && row.startedAt !== null
        ? formatClock(Math.max(0, now - row.startedAt - waitedMs(step?.asked ?? [], now)))
        : row.status === 'done' && workingMs > 0
          ? formatSpan(workingMs)
          : null,
  };
}
