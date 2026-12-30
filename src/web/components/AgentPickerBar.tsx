import { MAX_AGENTS_PER_RUN, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName, nameAgents } from '../../shared/wording.js';
import { NO_WEB_SEARCH, linkedOnes } from '../../shared/linked.js';
import { agentMeta, getProviderChipBadge } from '../lib/format.js';
import { inPicker, pickerWords } from '../lib/linked.js';
import { highestWarning, toPercent } from '../lib/usage.js';
import { AgentMark } from './AgentMark.js';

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
  const chosen = mentionOverride ?? selectedAgents;
  const shown = inPicker(chosen, providers);
  /** Linked ones that can be asked: above the box stands why the others cannot. */
  const linkedNow = linkedOnes(chosen).filter((id) => !pickerWords(id, providers)?.isOut);
  const goesNowhere = linkedNow.length === 0 && chosen.length > 0 && chosen.length === linkedOnes(chosen).length;
  const isFull = !singleSelect && !mentionOverride && chosen.length >= MAX_AGENTS_PER_RUN;

  return (
    <div>
      <div
        className="agent-picker-row"
        role="group"
        aria-label={singleSelect ? 'Select one AI agent' : 'Select AI agents'}
      >
        {shown.map((id) => {
          const meta = agentMeta(id);
          const health = healthMap.get(id);
          const { statusClass, badgeText } = getProviderChipBadge(health);
          const high = badgeText ? null : highestWarning(usage, id);
          const isPressed = chosen.includes(id);
          const linked = pickerWords(id, providers);

          if (linked) {
            return (
              <button
                key={id}
                type="button"
                aria-pressed={isPressed}
                className={`agent-chip linked ${meta.colorClass}${linked.isOut ? ' is-out' : ''}`}
                disabled={!isPressed && (linked.isOut || isFull)}
                onClick={() => onToggleAgent(id)}
                title={linked.long}
              >
                <AgentMark agentId={id} size={24} />
                <span className="agent-chip-text">
                  <bdi className="agent-chip-name">{meta.name}</bdi>
                  <span className="agent-chip-line">{linked.line}</span>
                </span>
              </button>
            );
          }

          return (
            <button
              key={id}
              type="button"
              aria-pressed={isPressed}
              className={`agent-chip ${meta.colorClass}`}
              disabled={isFull && !isPressed}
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
      {isFull && shown.length > chosen.length && (
        <div className="picker-hint" role="status">
          {MAX_AGENTS_PER_RUN} agents at most. Take one out to choose another.
        </div>
      )}
      {linkedNow.length > 0 && (
        <div className="picker-hint" role="status">
          {NO_WEB_SEARCH} with {linkedNow.length === 1 ? nameAgents(linkedNow) : 'the AIs you linked'}.
        </div>
      )}
      {mentionOverride && mentionOverride.length > 0 && !goesNowhere && (
        <div className="mention-hint" role="status">
          This message goes to{' '}
          {mentionOverride.map((id) => agentName(id)).join(', ')}
        </div>
      )}
    </div>
  );
}
