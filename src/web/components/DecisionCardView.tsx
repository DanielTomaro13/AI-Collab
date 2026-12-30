import { useId, useState } from 'react';
import { briefHas } from '../../shared/brief.js';
import { decisionEffect, type DecisionEffect } from '../../shared/decisions.js';
import type { DecisionCard, DecisionOption, RunMode } from '../../shared/types.js';
import type { DecisionProblem } from '../lib/decisions.js';
import { CheckIcon } from './Icons.js';
import { WithCode } from './WithCode.js';

interface DecisionCardViewProps {
  messageId: string;
  card: DecisionCard;
  /** What the agents would like to add to the Room Brief. */
  briefPatch?: string;
  /** What the Room Brief says now. */
  briefMd?: string;
  mode: RunMode;
  disabled?: boolean;
  onResolve: (messageId: string, option: DecisionOption) => Promise<DecisionProblem | null>;
}

const EFFECT_WORDS: Record<DecisionEffect['kind'], string> = {
  brief: 'Adds this to the Room Brief:',
  round: 'Starts one more round with this:',
  message: 'Sends this as your next message:',
};

/** Longer texts are cut to three lines. A shorter one is always shown whole. */
const LONG_CHARS = 120;

/** What the choice does, so that the owner knows before choosing. */
function EffectNote({ id, effect, done }: { id: string; effect: DecisionEffect; done: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const isLong = effect.text.length > LONG_CHARS || effect.text.split('\n').length > 3;
  const short = isLong && !showAll;
  return (
    <div className="decision-effect">
      <div id={id}>
        <p className="decision-effect-head">
          {done ? 'The Room Brief already says this:' : EFFECT_WORDS[effect.kind]}
        </p>
        <p
          id={`${id}-text`}
          className={short ? 'decision-effect-text short' : 'decision-effect-text'}
        >
          {short ? effect.text.replace(/\n\s*\n/g, '\n') : effect.text}
        </p>
      </div>
      {isLong && (
        <button
          type="button"
          className="btn-ghost"
          aria-expanded={showAll}
          aria-controls={`${id}-text`}
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? 'Show less' : 'Show all of it'}
        </button>
      )}
    </div>
  );
}

export function DecisionCardView({
  messageId,
  card,
  briefPatch,
  briefMd = '',
  mode,
  disabled,
  onResolve,
}: DecisionCardViewProps) {
  const id = useId();
  const [pendingOptionId, setPendingOptionId] = useState<string | null>(null);
  const [problem, setProblem] = useState<DecisionProblem | null>(null);

  const resolvedId = card.resolvedOptionId;
  const resolvedOption = resolvedId
    ? card.options.find((o) => o.id === resolvedId)
    : undefined;
  const resolvedLabel = card.resolvedLabel ?? resolvedOption?.label;

  const handleChoose = async (option: DecisionOption) => {
    if (resolvedId || pendingOptionId || disabled) return;
    setPendingOptionId(option.id);
    setProblem(null);
    try {
      setProblem(await onResolve(messageId, option));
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
            const effectId = `${id}-${opt.id}`;
            const effect = decisionEffect(opt, briefPatch, mode);
            return (
              <div
                key={opt.id}
                className={opt.recommended ? 'decision-option recommended' : 'decision-option'}
              >
                <button
                  type="button"
                  disabled={disabled || pendingOptionId !== null}
                  className="decision-option-btn"
                  aria-describedby={effectId}
                  onClick={() => void handleChoose(opt)}
                >
                  <span className="decision-option-label">
                    <span>{opt.label}</span>
                    {opt.recommended && <span className="role-pill">Recommended</span>}
                    {pendingOptionId === opt.id && <span className="role-pill">Saving…</span>}
                  </span>
                  {opt.description && (
                    <span className="decision-option-desc">{opt.description}</span>
                  )}
                </button>
                <EffectNote
                  id={effectId}
                  effect={effect}
                  done={effect.kind === 'brief' && briefHas(briefMd, effect.text)}
                />
              </div>
            );
          })}
        </div>
      )}

      {problem && !resolvedId && (
        <div className="notice-box" role="alert">
          <span>
            <WithCode text={problem.text} />
          </span>
          {problem.fix && (
            <button type="button" className="pill-btn" onClick={problem.fix.run}>
              {problem.fix.label}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
