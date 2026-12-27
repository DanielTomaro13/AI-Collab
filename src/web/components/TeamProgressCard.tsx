import type {
  MessageRecord,
  RunRecord,
  RunRoundRecord,
  WorkItemRecord,
} from '../../shared/types.js';
import {
  AGENT_META,
  COLLABORATE_PHASE_LABELS,
  buildTeamAgentRows,
  deriveCollaboratePhase,
} from '../lib/format.js';
import type { FullscreenContent } from './MarkdownView.js';

interface TeamProgressCardProps {
  run: RunRecord;
  rounds: RunRoundRecord[];
  messages: MessageRecord[];
  workItems: WorkItemRecord[];
  onExpand: (item: FullscreenContent) => void;
}

export function TeamProgressCard({
  run,
  rounds,
  messages,
  workItems,
  onExpand,
}: TeamProgressCardProps) {
  const phase = deriveCollaboratePhase(run, rounds, messages, workItems);
  const rows = buildTeamAgentRows({ run, messages, workItems, phase });

  return (
    <section className="team-progress-card" aria-label="Team progress" aria-live="polite">
      <header className="team-progress-head">
        <span className="team-progress-phase">{COLLABORATE_PHASE_LABELS[phase]}</span>
        <span className="option-card-desc">
          {run.selectedAgents.length} agents · live
        </span>
      </header>

      <ol className="team-progress-steps" aria-label="Collaborate phases">
        {(['plan', 'specialists', 'review', 'revision', 'converge'] as const).map((step) => {
          const order = ['plan', 'specialists', 'review', 'revision', 'converge'];
          const currentIdx = order.indexOf(phase === 'done' ? 'converge' : phase);
          const stepIdx = order.indexOf(step);
          const state =
            phase === 'done' || stepIdx < currentIdx
              ? 'done'
              : stepIdx === currentIdx
                ? 'active'
                : 'todo';
          if (step === 'revision' && phase !== 'revision' && phase !== 'done') {
            const hadRevision = rounds.some((r) => r.roundKind === 'team_revision');
            if (!hadRevision && phase !== 'converge') return null;
          }
          return (
            <li key={step} className={`team-progress-step ${state}`}>
              {COLLABORATE_PHASE_LABELS[step]}
            </li>
          );
        })}
      </ol>

      <div className="team-agent-rows">
        {rows.map((row) => {
          const meta = AGENT_META[row.agentId];
          if (!meta) return null;
          return (
            <button
              key={row.agentId}
              type="button"
              className={`team-agent-row ${meta.colorClass}`}
              onClick={() =>
                onExpand({
                  kind: 'markdown',
                  title: `${meta.name} · ${row.title}`,
                  markdown: row.message?.content ?? '',
                  messageId: row.message?.id,
                })
              }
            >
              <span className={`agent-dot ${meta.colorClass}`} aria-hidden="true" />
              <span className="team-agent-row-main">
                <span className="team-agent-row-title">
                  <span className="agent-name-tag">{meta.name}</span>
                  <span className="role-pill">{row.roleLabel}</span>
                  <span className="option-card-desc">{row.title}</span>
                </span>
                {row.snippet && <span className="team-agent-row-snippet">{row.snippet}</span>}
              </span>
              <span className={`team-status-pill ${row.status}`}>{row.status}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
