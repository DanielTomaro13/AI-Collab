import { describeNotReady, whyNotReady } from '../../shared/readiness.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { PROVIDER_DISPLAY_NAMES } from '../../shared/wording.js';
import { listReadyProviders } from '../lib/format.js';
import { ProviderReconnect } from './ProviderReconnect.js';

interface AskInsteadProps {
  /** Who the owner asks: by name in the message, or as the one chosen agent. */
  asked: ProviderId[];
  providers: ProviderHealth[];
  onAsk: (agent: ProviderId) => void;
  onReconnect: (provider: ProviderId) => Promise<void>;
}

/** Says before sending that nobody who is asked can answer, until when, and who can. */
export function AskInstead({ asked, providers, onAsk, onReconnect }: AskInsteadProps) {
  const ready = listReadyProviders(providers);
  const health = providers.filter((p) => asked.includes(p.provider));
  const reasons = health.flatMap((h) => {
    const reason = whyNotReady(h);
    return reason ? [{ agent: h.provider, ...reason }] : [];
  });
  if (asked.length === 0 || reasons.length < asked.length || ready.length === 0) return null;

  return (
    <div className="attachment-warning ask-instead" role="status">
      <span>{reasons.map((reason) => `${describeNotReady(reason)}.`).join(' ')}</span>
      <div className="turn-followups">
        {ready.map((id) => (
          <button key={id} type="button" className="pill-btn" onClick={() => onAsk(id)}>
            Ask {PROVIDER_DISPLAY_NAMES[id]}
            {ready.length === 1 && ' instead'}
          </button>
        ))}
      </div>
      <ProviderReconnect providers={health} onReconnect={onReconnect} />
    </div>
  );
}
