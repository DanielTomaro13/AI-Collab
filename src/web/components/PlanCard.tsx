import { useState } from 'react';
import type { RunAccessSnapshot } from '../../shared/access.js';
import type { PlanDecision, ProviderId, RunRecord, TeamPlan } from '../../shared/types.js';
import { AGENT_META, formatClock } from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import { AgentMark } from './AgentMark.js';

/** What the server says about a plan that waits for the owner. */
export interface PlanWait {
  runId: string;
  deadlineMs: number;
  /** Agents that can take a part. */
  participants?: ProviderId[];
}

interface PlanCardProps {
  run: RunRecord;
  plan: TeamPlan;
  /** Agents that can take over a part. */
  agents: ProviderId[];
  /** When the team starts by itself, if known. */
  deadlineMs: number | null;
  onDecide: (runId: string, decision: PlanDecision) => Promise<void>;
  onStop: () => void;
}

/** What the conversation allows but this agent cannot use. */
function missingAccess(run: RunRecord, id: ProviderId): string {
  const access = run.configSnapshot.access as RunAccessSnapshot | undefined;
  if (!access) return '';
  const own = access.agents[id];
  const noWeb = access.web && !own?.web;
  const noFiles = access.projectId !== null && !own?.files;
  if (!noWeb && !noFiles) return '';
  if (!own?.web && !own?.files) return 'chat only';
  return noWeb ? 'no web' : 'no files';
}

/** The team waits here until the owner agrees with who does what, or the time is up. */
export function PlanCard({ run, plan, agents, deadlineMs, onDecide, onStop }: PlanCardProps) {
  const now = useNow(deadlineMs !== null);
  const [owners, setOwners] = useState<Record<string, ProviderId>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);

  const titles = new Map(plan.subtasks.map((s) => [s.id, s.title]));
  const kept = plan.subtasks.filter((s) => !removed.includes(s.id));
  const leftMs = deadlineMs === null ? null : Math.max(0, deadlineMs - now);

  const decide = (action: PlanDecision['action']) => {
    setSending(true);
    const changedOwners = Object.fromEntries(
      kept.flatMap((s) => {
        const owner = owners[s.id];
        return owner && owner !== s.owner ? [[s.id, owner]] : [];
      }),
    );
    const given = Object.entries(answers).filter(([, answer]) => answer.trim());
    void onDecide(run.id, {
      action,
      ...(given.length > 0 ? { answers: Object.fromEntries(given) } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(action === 'approve' && Object.keys(changedOwners).length > 0
        ? { owners: changedOwners }
        : {}),
      ...(action === 'approve' && removed.length > 0 ? { remove: removed } : {}),
    }).finally(() => setSending(false));
  };

  return (
    <section className="plan-card" aria-label="Check the team's plan">
      <span className="sr-only" role="status">
        The team&apos;s plan is ready for you to check.
      </span>
      <header className="plan-card-head">
        <h3 className="team-progress-phase">Check the plan</h3>
        <span className="plan-card-countdown">
          {leftMs === null ? (
            'Starts by itself if you do not answer'
          ) : leftMs === 0 ? (
            'Starting…'
          ) : (
            <>
              Starts by itself in <time>{formatClock(leftMs + 999)}</time>
            </>
          )}
        </span>
      </header>

      <p className="plan-card-goal">{plan.goal}</p>

      {plan.questions?.map((question) => (
        <label key={question.id} className="field-group">
          <span className="field-label">{question.question}</span>
          <textarea
            className="plan-card-note"
            rows={1}
            maxLength={1000}
            value={answers[question.id] ?? ''}
            disabled={sending}
            placeholder="Your answer"
            onChange={(e) => setAnswers((prev) => ({ ...prev, [question.id]: e.target.value }))}
          />
          <span className="option-card-desc">
            {question.assumption
              ? `Without an answer the team goes by this: ${question.assumption}`
              : 'Without an answer the team decides.'}
          </span>
        </label>
      ))}

      <ol className="plan-card-list">
        {plan.subtasks.map((subtask, i) => {
          const isRemoved = removed.includes(subtask.id);
          const owner = owners[subtask.id] ?? subtask.owner;
          const options = agents.includes(owner) ? agents : [owner, ...agents];
          const after = subtask.dependsOn
            .filter((id) => !removed.includes(id))
            .map((id) => titles.get(id) ?? id);
          const facts = [
            subtask.role,
            ...(after.length > 0 ? [`after ${after.join(', ')}`] : []),
            missingAccess(run, owner),
          ];
          return (
            <li key={subtask.id} className={isRemoved ? 'plan-item removed' : 'plan-item'}>
              <div className="plan-item-head">
                <span className="relay-step-num">{i + 1}</span>
                <span className="plan-item-text">
                  <span className="option-card-title">{subtask.title}</span>
                  <span className="option-card-desc">
                    {isRemoved ? 'Left out' : facts.filter(Boolean).join(' · ')}
                  </span>
                </span>
              </div>
              <div className="plan-item-controls">
                {!isRemoved && (
                  <span className="agent-select">
                    <AgentMark agentId={owner} />
                    <select
                      aria-label={`Who does “${subtask.title}”`}
                      value={owner}
                      disabled={sending}
                      onChange={(e) =>
                        setOwners((prev) => ({
                          ...prev,
                          [subtask.id]: e.target.value as ProviderId,
                        }))
                      }
                    >
                      {options.map((id) => {
                        // The line above says it for the chosen agent, whose name has little room here.
                        const missing = id === owner ? '' : missingAccess(run, id);
                        return (
                          <option key={id} value={id}>
                            {missing ? `${AGENT_META[id].name} (${missing})` : AGENT_META[id].name}
                          </option>
                        );
                      })}
                    </select>
                  </span>
                )}
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={sending}
                  aria-label={`${isRemoved ? 'Put back' : 'Remove'} “${subtask.title}”`}
                  onClick={() =>
                    setRemoved((prev) =>
                      isRemoved ? prev.filter((id) => id !== subtask.id) : [...prev, subtask.id],
                    )
                  }
                >
                  {isRemoved ? 'Put back' : 'Remove'}
                </button>
              </div>
            </li>
          );
        })}
      </ol>

      <label className="field-group">
        <span className="field-label">Note for the team (optional)</span>
        <textarea
          className="plan-card-note"
          rows={2}
          maxLength={4000}
          value={note}
          disabled={sending}
          placeholder="Anything they should know before they start"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>

      {kept.length === 0 && (
        <p className="option-card-desc" role="status">
          Keep at least one part, or let one AI answer.
        </p>
      )}

      <div className="plan-card-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={sending || kept.length === 0}
          onClick={() => decide('approve')}
        >
          Start
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={sending}
          onClick={() => decide('solo')}
        >
          Let one AI answer
        </button>
        <button type="button" className="btn-ghost danger" disabled={sending} onClick={onStop}>
          Stop
        </button>
      </div>
    </section>
  );
}
