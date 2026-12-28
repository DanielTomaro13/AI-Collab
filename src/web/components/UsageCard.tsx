import { useState } from 'react';
import type { ProviderUsage, UsageOverview, UsageWindow } from '../../shared/usage.js';
import type { ProviderId } from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import { formatReset, isHigh, isOutdated, toPercent } from '../lib/usage.js';
import { AgentMark } from './AgentMark.js';
import { WarningIcon } from './Icons.js';

interface UsageCardProps {
  usage: UsageOverview;
  /** Agents that are set up. */
  agents: ProviderId[];
  onRefresh: () => Promise<void>;
}

export function UsageCard({ usage, agents, onRefresh }: UsageCardProps) {
  const [refreshing, setRefreshing] = useState(false);
  const shown = usage.providers.filter((entry) => agents.includes(entry.provider));
  if (shown.length === 0) return null;

  return (
    <section className="settings-card" aria-label="Subscription use">
      <div className="settings-row">
        <h3 className="card-heading">Subscription use</h3>
        {shown.some((entry) => entry.canRefresh) && (
          <button
            type="button"
            className="pill-btn"
            disabled={refreshing}
            aria-label="Refresh subscription use"
            onClick={() => {
              setRefreshing(true);
              void onRefresh().finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>
      {shown.map((entry) => (
        <ProviderUsageRow key={entry.provider} entry={entry} />
      ))}
    </section>
  );
}

function ProviderUsageRow({ entry }: { entry: ProviderUsage }) {
  const { name } = AGENT_META[entry.provider];
  const { messages } = entry.last7Days;
  return (
    <div className="usage-provider">
      <div className="usage-provider-head">
        <AgentMark agentId={entry.provider} />
        <span className="agent-name-tag">{name}</span>
        <span className="option-card-desc">
          {messages} {messages === 1 ? 'answer' : 'answers'} here in 7 days
        </span>
      </div>
      {entry.windows.map((window) => (
        <UsageMeter key={window.key} name={name} window={window} />
      ))}
      {entry.windows.length === 0 && (
        <span className="option-card-desc">
          {entry.note ?? 'No figures yet. They appear after the next answer.'}
        </span>
      )}
    </div>
  );
}

export function UsageMeter({ name, window }: { name: string; window: UsageWindow }) {
  const outdated = isOutdated(window);
  const percent = window.utilization === null || outdated ? null : toPercent(window.utilization);
  const high = isHigh(window);
  if (percent === null && window.resetsAtMs === null) return null;

  return (
    <div className={high ? 'usage-meter high' : 'usage-meter'}>
      <div className="usage-meter-head">
        <span>{window.label}</span>
        {percent !== null && (
          <span className="usage-meter-value">
            {high && <WarningIcon size={13} />}
            {percent}% used
          </span>
        )}
      </div>
      {percent !== null && (
        <progress
          className="usage-bar"
          value={percent}
          max={100}
          aria-label={`${name}, ${window.label}`}
        />
      )}
      {window.resetsAtMs !== null && (
        <span className="option-card-desc">
          {outdated ? 'Started again at' : 'Resets'} {formatReset(window.resetsAtMs)}
        </span>
      )}
    </div>
  );
}
