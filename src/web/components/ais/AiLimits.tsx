import { useState } from 'react';
import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../../shared/types.js';
import type { UsageOverview } from '../../../shared/usage.js';
import { agentName } from '../../../shared/wording.js';
import type { WorkShare, WorkloadOverview } from '../../../shared/workload.js';
import { sayMoney } from '../../lib/linked.js';
import { UsageMeter } from '../UsageCard.js';
import { ShareChoice } from './ShareChoice.js';

interface AiLimitsProps {
  agent: ProviderId;
  providers: ProviderHealth[];
  usage: UsageOverview | null;
  /** How much each should do. Missing until the Mac has said it. */
  shares: WorkloadOverview['shares'] | undefined;
  onRefreshUsage: () => Promise<void>;
  onShare: (share: WorkShare) => void;
}

/** How full the subscription is, or what it cost, and how much of the work it should get. */
export function AiLimits({ agent, providers, usage, shares, onRefreshUsage, onShare }: AiLimitsProps) {
  const [refreshing, setRefreshing] = useState(false);
  const title = isBuiltIn(agent) ? 'How full it is' : 'What it costs';
  const entry = usage?.providers.find(({ provider }) => provider === agent);
  const windows = entry?.windows ?? [];
  return (
    <section className="settings-card" aria-label={title}>
      <div className="settings-row">
        <h3 className="card-heading">{title}</h3>
        {entry?.canRefresh && (
          <button
            type="button"
            className="pill-btn"
            disabled={refreshing}
            aria-label="Refresh subscription use"
            onClick={() => {
              setRefreshing(true);
              void onRefreshUsage().finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>
      {windows.map((window) => (
        <UsageMeter key={window.key} name={agentName(agent)} window={window} />
      ))}
      <span className="option-card-desc">
        {!usage
          ? 'Loading…'
          : windows.length > 0
            ? 'Your provider only says how full it is, not what filled it.'
            : (sayMoney(agent, providers, usage) ?? entry?.note ?? 'No figures yet. They appear after the next answer.')}
      </span>
      {shares && (
        <div className="ai-share">
          <h4 className="field-label">How much should it do?</h4>
          <ShareChoice agent={agent} share={shares[agent]} usage={usage} onChange={onShare} />
          <span className="option-card-desc">
            Guides Auto and team plans. When you pick it yourself, it always takes part.
          </span>
        </div>
      )}
    </section>
  );
}
