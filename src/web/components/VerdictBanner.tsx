import type { SynthesisVerdict } from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import { BriefIcon, CopyIcon, ShareIcon } from './Icons.js';

interface VerdictBannerProps {
  verdict: SynthesisVerdict;
  synthesisContent: string;
  moderatorLabel: string;
  onApplyBrief?: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

export function VerdictBanner({
  verdict,
  synthesisContent,
  moderatorLabel,
  onApplyBrief,
  onToast,
}: VerdictBannerProps) {
  const confidencePct =
    typeof verdict.confidence === 'number' ? `${Math.round(verdict.confidence * 100)}%` : null;

  const heading =
    verdict.consensus === 'unanimous'
      ? 'Consensus Reached'
      : verdict.consensus === 'majority'
        ? 'Majority Verdict'
        : 'Split Verdict';

  const filledCount =
    verdict.consensus === 'unanimous' ? 3 : verdict.consensus === 'majority' ? 2 : 1;
  const barClass =
    verdict.consensus === 'unanimous'
      ? 'filled-success'
      : verdict.consensus === 'majority'
        ? 'filled-accent'
        : 'filled-warning';

  const dissentAgents = (verdict.dissent_by ?? [])
    .map((id) => AGENT_META[id]?.name ?? id)
    .join(', ');

  const handleCopy = () => {
    const text = [
      `${heading}${confidencePct ? ` (${confidencePct})` : ''}`,
      verdict.recommended_action ? `Recommendation: ${verdict.recommended_action}` : '',
      synthesisContent,
    ]
      .filter(Boolean)
      .join('\n\n');
    void navigator.clipboard?.writeText(text).then(() => onToast('Verdict copied'));
  };

  const handleShare = async () => {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
      handleCopy();
      return;
    }
    try {
      await navigator.share({
        title: `AI-Collab: ${heading}`,
        text: `${heading}\n\n${verdict.recommended_action ?? synthesisContent.slice(0, 600)}`,
      });
    } catch {
      // User cancelled share sheet
    }
  };

  return (
    <section className="verdict-banner" aria-label="Council Verdict">
      <div className={`verdict-header ${verdict.consensus}`}>
        <div className="verdict-title-row">
          <div className="verdict-badge">
            <span>
              {verdict.consensus === 'unanimous'
                ? '●'
                : verdict.consensus === 'majority'
                  ? '◐'
                  : '⚡'}
            </span>
            <span>
              {heading}
              {confidencePct ? ` · ${confidencePct}` : ''}
            </span>
          </div>
          <div className="verdict-meter" aria-label={`Consensus level: ${verdict.consensus}`}>
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className={
                  i < filledCount ? `verdict-meter-bar ${barClass}` : 'verdict-meter-bar'
                }
              />
            ))}
          </div>
        </div>

        {verdict.recommended_action && (
          <p className="verdict-recommendation">{verdict.recommended_action}</p>
        )}
        <span className="option-card-desc">Synthesized by {moderatorLabel}</span>
      </div>

      {(dissentAgents || verdict.dissent_note) && (
        <div className="vs-callout">
          <span className="vs-callout-head">
            VS · Dissent{dissentAgents ? ` (${dissentAgents})` : ''}
          </span>
          <span>
            {verdict.dissent_note || `${dissentAgents} raised an alternative perspective.`}
          </span>
        </div>
      )}

      {verdict.open_questions && verdict.open_questions.length > 0 && (
        <details className="verdict-open-questions">
          <summary>Open Questions ({verdict.open_questions.length})</summary>
          <ul>
            {verdict.open_questions.map((q, idx) => (
              <li key={idx}>{q}</li>
            ))}
          </ul>
        </details>
      )}

      <div className="verdict-actions-bar">
        <button type="button" className="pill-btn" onClick={handleCopy}>
          <CopyIcon />
          Copy
        </button>
        {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
          <button type="button" className="pill-btn" onClick={() => void handleShare()}>
            <ShareIcon />
            Share
          </button>
        )}
        {verdict.brief_patch && onApplyBrief && (
          <button
            type="button"
            className="pill-btn active"
            onClick={() => onApplyBrief(verdict.brief_patch!)}
          >
            <BriefIcon />
            Apply to Brief
          </button>
        )}
      </div>
    </section>
  );
}
