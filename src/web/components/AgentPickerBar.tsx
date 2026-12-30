import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import { agentMeta, getProviderChipBadge, listAvailableAgents } from '../lib/format.js';
import { highestWarning, toPercent } from '../lib/usage.js';

interface AgentPickerBarProps {
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  mentionOverride: ProviderId[] | null;
  usage?: UsageOverview | null;
  singleSelect?: boolean;
  onToggleAgent: (id: ProviderId) => void;
}

export function AgentPickerBar({
  selectedAgents,
  providers,
  mentionOverride,
  usage = null,
  singleSelect,
  onToggleAgent,
}: AgentPickerBarProps) {
  const healthMap = new Map(providers.map((p) => [p.provider, p]));

  return (
    <div>
      <div
        className="agent-picker-row"
        role="group"
        aria-label={singleSelect ? 'Select one AI agent' : 'Select AI agents'}
      >
        {listAvailableAgents(providers).map((id) => {
          const meta = agentMeta(id);
          const health = healthMap.get(id);
          const { statusClass, badgeText } = getProviderChipBadge(health);
          const high = badgeText ? null : highestWarning(usage, id);
          const isPressed = mentionOverride
            ? mentionOverride.includes(id)
            : selectedAgents.includes(id);

          return (
            <button
              key={id}
              type="button"
              aria-pressed={isPressed}
              className={`agent-chip ${meta.colorClass}`}
              onClick={() => onToggleAgent(id)}
              title={
                health?.detail ??
                `${meta.name}${badgeText ? ` (${badgeText})` : ''}`
              }
            >
              <span className={`chip-status-dot ${statusClass}`} aria-hidden="true" />
              <span className="agent-chip-label">{meta.name}</span>
              {badgeText && (
                <span
                  className={statusClass === 'auth' ? 'chip-badge auth' : 'chip-badge'}
                >
                  {badgeText}
                </span>
              )}
              {high && (
                <span className="chip-badge">
                  <span className="sr-only">{high.label} </span>
                  {toPercent(high.utilization ?? 0)}%<span className="sr-only"> used</span>
                </span>
              )}
            </button>
          );
        })}
      </div>
      {mentionOverride && mentionOverride.length > 0 && (
        <div className="mention-hint" role="status">
          This message goes to{' '}
          {mentionOverride.map((id) => agentName(id)).join(', ')}
        </div>
      )}
    </div>
  );
}
