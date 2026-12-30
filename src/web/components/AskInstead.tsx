import { goneHealth } from '../../shared/linked.js';
import { describeNotReady, whyNotReady } from '../../shared/readiness.js';
import { isBuiltIn, type LeftOut, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { listReadyProviders } from '../lib/format.js';
import { ProviderReconnect } from './ProviderReconnect.js';

interface AskInsteadProps {
  /** Who the owner asks: by name in the message, or as the one chosen agent. */
  asked: ProviderId[];
  providers: ProviderHealth[];
  onAsk: (agent: ProviderId) => void;
  onReconnect: (provider: ProviderId) => Promise<void>;
}

const healthOf = (asked: ProviderId[], providers: ProviderHealth[]): ProviderHealth[] => {
  // A linked AI that is not in the list was removed on the Mac.
  const gone = asked.flatMap((id) => (isBuiltIn(id) || providers.some((p) => p.provider === id) ? [] : goneHealth(id)));
  return [...providers.filter((p) => asked.includes(p.provider)), ...gone];
};

/** Why nobody who is asked can answer, while others could. Null when there is nothing to say. */
export function whyNobodyAsked(asked: ProviderId[], providers: ProviderHealth[]): LeftOut[] | null {
  if (asked.length === 0 || listReadyProviders(providers).length === 0) return null;
  const reasons = healthOf(asked, providers).flatMap((h) => {
    const reason = whyNotReady(h);
    return reason ? [{ agent: h.provider, ...reason }] : [];
  });
  return reasons.length < asked.length ? null : reasons;
}

/** Says before sending that nobody who is asked can answer, until when, and who can. */
export function AskInstead({ asked, providers, onAsk, onReconnect }: AskInsteadProps) {
  const reasons = whyNobodyAsked(asked, providers);
  if (!reasons) return null;
  const ready = listReadyProviders(providers);

  return (
    <div className="attachment-warning ask-instead" role="status">
      <span>{reasons.map((reason) => `${describeNotReady(reason)}.`).join(' ')}</span>
      <div className="turn-followups">
        {ready.map((id) => (
          <button key={id} type="button" className="pill-btn" onClick={() => onAsk(id)}>
            Ask {agentName(id)}
            {ready.length === 1 && ' instead'}
          </button>
        ))}
      </div>
      <ProviderReconnect providers={healthOf(asked, providers)} onReconnect={onReconnect} />
    </div>
  );
}
