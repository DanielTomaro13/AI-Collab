import { isBuiltIn, type ProviderHealth, type RunRecord } from '../../shared/types.js';
import {
  countTeam,
  formatRoutingBadgeLabel,
  listReadyProviders,
  shouldShowRoutingBadge,
} from '../lib/format.js';
import { sayPlaceAndMoney } from '../lib/linked.js';

interface RoutingBadgeProps {
  run: RunRecord;
  providers: ProviderHealth[];
  escalating?: boolean;
  escalateAvailable?: boolean;
  onEscalate?: (runId: string) => void;
}

export function RoutingBadge({
  run,
  providers,
  escalating,
  escalateAvailable = true,
  onEscalate,
}: RoutingBadgeProps) {
  if (!shouldShowRoutingBadge(run)) return null;
  const label = formatRoutingBadgeLabel(run);

  const completed = run.status === 'completed' || run.status === 'completed_degraded';
  const healthyCount = countTeam(run, providers);
  const where = sayPlaceAndMoney(run.selectedAgents, providers);
  const canEscalate =
    completed &&
    escalateAvailable &&
    healthyCount >= 2 &&
    Boolean(onEscalate);
  // Not above every answer of the one AI that somebody has linked, and not where a second one can be chosen by hand.
  const showEscalateHint =
    completed &&
    escalateAvailable &&
    healthyCount < 2 &&
    listReadyProviders(providers).length < 2 &&
    run.selectedAgents.every(isBuiltIn) &&
    Boolean(onEscalate);
  if (!label && !canEscalate && !showEscalateHint) return null;

  return (
    <div className="routing-badge" role="status">
      {label && <span className="routing-badge-label">{label}</span>}
      {canEscalate && (
        <button
          type="button"
          className="pill-btn routing-escalate-btn"
          disabled={escalating}
          onClick={() => onEscalate?.(run.id)}
        >
          {escalating ? 'Asking the team…' : 'Ask the whole team →'}
        </button>
      )}
      {canEscalate && where && <span className="routing-escalate-hint">{where}</span>}
      {showEscalateHint && (
        <span className="routing-escalate-hint">The team needs two agents that are ready</span>
      )}
    </div>
  );
}
