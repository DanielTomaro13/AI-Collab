import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { AGENT_META, getProviderChipBadge, listAvailableAgents } from '../lib/format.js';
import { highestWarning, toPercent } from '../lib/usage.js';

interface AgentPickerBarProps {
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  mentionOverride: ProviderId[] | null;
  usage?: UsageOverview | null;
  disabled?: boolean;
  singleSelect?: boolean;
  onToggleAgent: (id: ProviderId) => void;
}

export function AgentPickerBar({
  selectedAgents,
  providers,
  mentionOverride,
  usage = null,
  disabled,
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
          const meta = AGENT_META[id];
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
              disabled={disabled}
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
          @mention override for this turn:{' '}
          {mentionOverride.map((id) => AGENT_META[id].name).join(', ')}
        </div>
      )}
    </div>
  );
}
