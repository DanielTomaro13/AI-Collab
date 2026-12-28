import { useState } from 'react';
import type { RunRecord } from '../../shared/types.js';
import { isRunActive } from '../lib/format.js';
import { NO_PLAN_DRAFT, typedAtPlan, useUnsentDraft, writePlanDraft } from '../lib/plan-draft.js';

interface UnsentAnswersProps {
  run: RunRecord;
  onSendNote: (text: string) => Promise<boolean>;
  onPutInBox: (text: string) => void;
}

/** What was typed at the plan when the team went on without it. The owner decides what becomes of it. */
export function UnsentAnswers({ run, onSendNote, onPutInBox }: UnsentAnswersProps) {
  const draft = useUnsentDraft(run.id);
  const text = typedAtPlan(draft);
  const [sending, setSending] = useState(false);
  if (!text || run.status === 'waiting_steer') return null;

  const working = isRunActive(run.status);
  const forget = () => writePlanDraft(run.id, NO_PLAN_DRAFT);
  const use = async () => {
    if (!working) {
      onPutInBox(text);
      forget();
      return;
    }
    setSending(true);
    if (await onSendNote(text)) forget();
    setSending(false);
  };

  return (
    <section className="notice-box" aria-label="Not sent to the team">
      <strong>The team does not have what you typed:</strong>
      <div className="unsent-text">
        {draft.questions.map(
          ({ id, question }) =>
            draft.answers[id]?.trim() && (
              <p key={id}>
                <span className="option-card-desc">{question}</span>
                <br />
                {draft.answers[id]}
              </p>
            ),
        )}
        {draft.note.trim() && <p>{draft.note}</p>}
      </div>
      <div className="turn-followups">
        <button type="button" className="btn-primary" disabled={sending} onClick={() => void use()}>
          {working ? 'Send it now' : 'Put it in the message box'}
        </button>
        <button type="button" className="btn-secondary" disabled={sending} onClick={forget}>
          Throw it away
        </button>
      </div>
    </section>
  );
}
