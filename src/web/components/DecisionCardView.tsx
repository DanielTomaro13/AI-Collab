import { useState } from 'react';
import type { DecisionCard } from '../../shared/types.js';
import { CheckIcon } from './Icons.js';

interface DecisionCardViewProps {
  messageId: string;
  card: DecisionCard;
  disabled?: boolean;
  onResolve: (messageId: string, optionId: string) => Promise<void>;
}

export function DecisionCardView({
  messageId,
  card,
  disabled,
  onResolve,
}: DecisionCardViewProps) {
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);

  const resolvedId = card.resolvedOptionId;
  const resolvedOption = resolvedId
    ? card.options.find((o) => o.id === resolvedId)
    : undefined;
  const resolvedLabel = card.resolvedLabel ?? resolvedOption?.label;

  const handleChoose = async (optionId: string) => {
    if (resolvedId || pendingOptionId || disabled) return;
    setPendingOptionId(optionId);
    try {
      await onResolve(messageId, optionId);
    } finally {
      setPendingOptionId(null);
    }
  };

  return (
    <section className="decision-card" aria-label="Decision required">
      <p className="decision-card-prompt">{card.prompt}</p>

      {resolvedId ? (
        <div className="decision-resolved-pill" role="status">
          <CheckIcon />
          <span>You chose: {resolvedLabel ?? resolvedId}</span>
        </div>
      ) : (
        <div className="decision-options">
          {card.options.map((opt) => {
            const isPending = pendingOptionId === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled || pendingOptionId !== null}
                className={
                  opt.recommended
                    ? 'decision-option-btn recommended'
                    : 'decision-option-btn'
                }
                onClick={() => void handleChoose(opt.id)}
              >
                <span className="decision-option-label">
                  <span>{opt.label}</span>
                  {opt.recommended && <span className="role-pill">Recommended</span>}
                  {isPending && <span className="role-pill">Saving…</span>}
                </span>
                {opt.description && (
                  <span className="decision-option-desc">{opt.description}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
