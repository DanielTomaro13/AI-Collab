import { PROVIDER_IDS, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { AGENT_META, getProviderChipBadge } from '../lib/format.js';

interface AgentPickerBarProps {
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  mentionOverride: ProviderId[] | null;
  disabled?: boolean;
  singleSelect?: boolean;
  onToggleAgent: (id: ProviderId) => void;
}

export function AgentPickerBar({
  selectedAgents,
  providers,
  mentionOverride,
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
        {PROVIDER_IDS.map((id) => {
          const meta = AGENT_META[id];
          const health = healthMap.get(id);
          const { statusClass, badgeText } = getProviderChipBadge(health);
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
