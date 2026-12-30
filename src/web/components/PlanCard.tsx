import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { RunAccessSnapshot } from '../../shared/access.js';
import { openQuestions } from '../../shared/plan-answers.js';
import type { PlanDecision, ProviderId, RunRecord, TeamPlan } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { formatClock } from '../lib/format.js';
import { useNow } from '../lib/hooks.js';
import { NO_PLAN_DRAFT, readPlanDraft, sendPlanDraft, writePlanDraft, type PlanDraft } from '../lib/plan-draft.js';
import { AgentMark } from './AgentMark.js';

/** What the server says about a plan that waits for the owner. */
export interface PlanWait {
  runId: string;
  /** When the team starts by itself. Null when it waits for as long as the owner needs. */
  deadlineMs: number | null;
  /** Agents that can take a part. */
  participants?: ProviderId[];
}

interface PlanCardProps {
  run: RunRecord;
  plan: TeamPlan;
  /** Agents that can take over a part. */
  agents: ProviderId[];
  /** When the team starts by itself, if known. */
  wait: PlanWait | null;
  /** True once the team has the answer. */
  onDecide: (runId: string, decision: PlanDecision) => Promise<boolean>;
  onHold: (runId: string, asked: boolean) => Promise<void>;
  onStop: () => void;
}

const accessOf = (run: RunRecord) => run.configSnapshot.access as RunAccessSnapshot | undefined;

type Part = TeamPlan['subtasks'][number];

/** The part changes files, and this agent may not do that. */
const cannotChange = (run: RunRecord, part: Part, id: ProviderId) =>
  Boolean(part.files?.length && accessOf(run)?.changes && !accessOf(run)?.agents[id]?.changes);

/** Which files a part changes, or that its agent cannot do that. */
function describeFiles(run: RunRecord, part: Part, id: ProviderId): string | null {
  if (!part.files?.length || !accessOf(run)?.changes) return null;
  if (cannotChange(run, part, id)) {
    return `${agentName(id)} cannot change files. This part is about ${part.files.join(', ')}.`;
  }
  return `Will change: ${part.files.join(', ')}`;
}

/** What the conversation allows but this agent cannot use. */
function missingAccess(run: RunRecord, id: ProviderId): string {
  const access = accessOf(run);
  if (!access) return '';
  const own = access.agents[id];
  const noWeb = access.web && !own?.web;
  const seesFiles = own?.files || own?.text;
  const noFiles = access.projectId !== null && !seesFiles;
  if (!noWeb && !noFiles) return '';
  if (!own?.web && !seesFiles) return 'chat only';
  return noWeb ? 'no web' : 'no files';
}

function startsWhen(wait: PlanWait | null, leftMs: number | null): ReactNode {
  if (!wait) return 'Starts by itself if you do not answer';
  if (leftMs === null) return 'Waits for you';
  if (leftMs === 0) return 'Starting…';
  return (
    <>
      Starts by itself in <time>{formatClock(leftMs + 999)}</time>
    </>
  );
}

/** The team waits here until the owner agrees with who does what, or the time is up. */
export function PlanCard({ run, plan, agents, wait, onDecide, onHold, onStop }: PlanCardProps) {
  const deadlineMs = wait?.deadlineMs ?? null;
  const now = useNow(deadlineMs !== null);
  const [draft, setDraft] = useState(() => readPlanDraft(run.id));
  const { owners, removed, answers, note } = draft;
  const [sending, setSending] = useState(false);

  const change = (next: (before: PlanDraft) => Partial<PlanDraft>) => {
    const changed = { ...draft, questions: plan.questions ?? [], ...next(draft) };
    setDraft(changed);
    writePlanDraft(run.id, changed);
  };

  const holdingRef = useRef(false);
  const hold = (asked: boolean) => {
    if (holdingRef.current) return;
    holdingRef.current = true;
    void onHold(run.id, asked).finally(() => {
      holdingRef.current = false;
    });
  };
  // Whoever has begun to answer must not lose the race against the clock.
  useEffect(() => {
    if (draft !== NO_PLAN_DRAFT && deadlineMs !== null) hold(false);
    // A failed try is repeated with the next change and when the page is back in touch.
  }, [draft, wait]);

  const titles = new Map(plan.subtasks.map((s) => [s.id, s.title]));
  const kept = plan.subtasks.filter((s) => !removed.includes(s.id));
  const leftMs = deadlineMs === null ? null : Math.max(0, deadlineMs - now);

  const open = openQuestions(plan, draft).length;

  const decide = (action: PlanDecision['action']) => {
    const changedOwners = Object.fromEntries(
      kept.flatMap((s) => {
        const owner = owners[s.id];
        return owner && owner !== s.owner ? [[s.id, owner]] : [];
      }),
    );
    const given = Object.entries(answers).filter(([, answer]) => answer.trim());
    const decision: PlanDecision = {
      action,
      ...(given.length > 0 ? { answers: Object.fromEntries(given) } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(action === 'approve' && Object.keys(changedOwners).length > 0
        ? { owners: changedOwners }
        : {}),
      ...(action === 'approve' && removed.length > 0 ? { remove: removed } : {}),
    };
    setSending(true);
    void sendPlanDraft(run.id, () => onDecide(run.id, decision)).finally(() => setSending(false));
  };

  return (
    <section className="plan-card" aria-label="Check the team's plan">
      <span className="sr-only" role="status">
        The team&apos;s plan is ready for you to check.
      </span>
      <header className="plan-card-head">
        <h3 className="team-progress-phase">Check the plan</h3>
        <span className="plan-card-countdown">{startsWhen(wait, leftMs)}</span>
        {leftMs !== null && leftMs > 0 && (
          <button type="button" className="pill-btn" disabled={sending} onClick={() => hold(true)}>
            Wait for me
          </button>
        )}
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
            onChange={(e) =>
              change((prev) => ({ answers: { ...prev.answers, [question.id]: e.target.value } }))
            }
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
          const files = describeFiles(run, subtask, owner);
          return (
            <li key={subtask.id} className={isRemoved ? 'plan-item removed' : 'plan-item'}>
              <div className="plan-item-head">
                <span className="relay-step-num">{i + 1}</span>
                <span className="plan-item-text">
                  <span className="option-card-title">{subtask.title}</span>
                  <span className="option-card-desc">
                    {isRemoved ? 'Left out' : facts.filter(Boolean).join(' · ')}
                  </span>
                  {!isRemoved && files && (
                    <span className={cannotChange(run, subtask, owner) ? 'plan-item-files blocked' : 'plan-item-files'}>
                      {files}
                    </span>
                  )}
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
                        change((prev) => ({
                          owners: { ...prev.owners, [subtask.id]: e.target.value as ProviderId },
                        }))
                      }
                    >
                      {options.map((id) => {
                        // The line above says it for the chosen agent, whose name has little room here.
                        const missing =
                          id === owner
                            ? ''
                            : cannotChange(run, subtask, id)
                              ? 'cannot change files'
                              : missingAccess(run, id);
                        return (
                          <option key={id} value={id}>
                            {missing ? `${agentName(id)} (${missing})` : agentName(id)}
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
                    change((prev) => ({
                      removed: isRemoved
                        ? prev.removed.filter((id) => id !== subtask.id)
                        : [...prev.removed, subtask.id],
                    }))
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
          onChange={(e) => change(() => ({ note: e.target.value }))}
        />
      </label>

      {open > 0 && (
        <p className="option-card-desc" role="status">
          {open === 1
            ? 'One question is still open. The team decides that by itself.'
            : `${open} questions are still open. The team decides those by itself.`}
        </p>
      )}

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
