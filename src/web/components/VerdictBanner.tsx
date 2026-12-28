import { briefHas } from '../../shared/brief.js';
import type { SynthesisVerdict } from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import { BriefIcon, CheckIcon, CopyIcon, ShareIcon } from './Icons.js';

interface VerdictBannerProps {
  verdict: SynthesisVerdict;
  synthesisContent: string;
  moderatorLabel: string;
  /** What the Room Brief says now. */
  briefMd?: string;
  onApplyBrief?: (briefPatch: string) => void;
  onToast: (msg: string) => void;
}

export function VerdictBanner({
  verdict,
  synthesisContent,
  moderatorLabel,
  briefMd = '',
  onApplyBrief,
  onToast,
}: VerdictBannerProps) {
  const confidencePct =
    typeof verdict.confidence === 'number' ? `${Math.round(verdict.confidence * 100)}%` : null;

  const heading =
    verdict.consensus === 'unanimous'
      ? 'Consensus reached'
      : verdict.consensus === 'majority'
        ? 'Majority verdict'
        : 'Split verdict';

  const filledCount =
    verdict.consensus === 'unanimous' ? 3 : verdict.consensus === 'majority' ? 2 : 1;
  const barClass =
    verdict.consensus === 'unanimous'
      ? 'filled-success'
      : verdict.consensus === 'majority'
        ? 'filled-accent'
        : 'filled-warning';

  const inBrief = briefHas(briefMd, verdict.brief_patch ?? '');

  const dissentAgents = (verdict.dissent_by ?? [])
    .map((id) => AGENT_META[id]?.name ?? id)
    .join(', ');

  const handleCopy = () => {
    const text = [
      `${heading}${confidencePct ? ` (${confidencePct} sure)` : ''}`,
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
            {heading}
            {confidencePct ? ` · ${confidencePct} sure` : ''}
          </div>
          <div className="verdict-meter" aria-hidden="true">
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
        <span className="option-card-desc">Summed up by {moderatorLabel}</span>
      </div>

      {(dissentAgents || verdict.dissent_note) && (
        <div className="vs-callout">
          <span className="vs-callout-head">
            {dissentAgents ? `${dissentAgents} sees it differently` : 'Not everyone agrees'}
          </span>
          <span>
            {verdict.dissent_note || 'There was no further explanation.'}
          </span>
        </div>
      )}

      {verdict.open_questions && verdict.open_questions.length > 0 && (
        <details className="verdict-open-questions">
          <summary>Open questions ({verdict.open_questions.length})</summary>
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
            className={inBrief ? 'pill-btn' : 'pill-btn active'}
            disabled={inBrief}
            onClick={() => onApplyBrief(verdict.brief_patch!)}
          >
            {inBrief ? <CheckIcon /> : <BriefIcon />}
            {inBrief ? 'In the Room Brief' : 'Apply to Brief'}
          </button>
        )}
      </div>
    </section>
  );
}
