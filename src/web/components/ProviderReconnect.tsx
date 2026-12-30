import { useState } from 'react';
import { getLoginCommand } from '../../shared/errors.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { isLoginExpired } from '../lib/format.js';
import { AIS_COMMAND } from '../lib/linked.js';

interface ProviderReconnectProps {
  providers: ProviderHealth[];
  onReconnect: (provider: ProviderId) => Promise<void>;
}

/** Only the owner knows that the account of a company was topped up. */
const hasNoCredit = ({ linked }: ProviderHealth): boolean => linked?.state === 'no_credit';

/** For each provider whose login expired, and each company without credit: what to do, and a way back in. */
export function ProviderReconnect({ providers, onReconnect }: ProviderReconnectProps) {
  const [pending, setPending] = useState<ProviderId | null>(null);

  return providers.filter((one) => isLoginExpired(one) || hasNoCredit(one)).map((h) => (
    <div key={h.provider} className="settings-row provider-reconnect">
      <span className="option-card-desc">
        {hasNoCredit(h) ? (
          <>{agentName(h.provider)}: top up your account there.</>
        ) : h.linked ? (
          <>
            {agentName(h.provider)}: enter a new key with <code>{AIS_COMMAND}</code> on your Mac.
          </>
        ) : h.transport === 'api' ? (
          <>{agentName(h.provider)}: its API key was refused. Check it in .env on your Mac.</>
        ) : (
          <>
            {agentName(h.provider)}: run <code>{getLoginCommand(h.provider)}</code> on your Mac.
          </>
        )}
      </span>
      <button
        type="button"
        className="pill-btn"
        disabled={pending !== null}
        onClick={() => {
          setPending(h.provider);
          void onReconnect(h.provider).finally(() => setPending(null));
        }}
      >
        {h.linked || h.transport === 'api' ? 'Try again' : "I've logged in, try again"}
      </button>
    </div>
  ));
}
