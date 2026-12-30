import type { ReactNode } from 'react';
import {
  COUNCIL_LENSES,
  type CouncilConfig,
  type PlanCheck,
  type ProviderHealth,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
} from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { agentName } from '../../shared/wording.js';
import {
  LENS_LABELS,
  MODE_LABELS,
  defaultRelaySteps,
  joinNames,
  listAvailableAgents,
  listReadyProviders,
  type ComposerIntent,
} from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { inPicker, linkedViews, pickerWords } from '../lib/linked.js';
import { highestWarning, toPercent } from '../lib/usage.js';
import { AgentMark } from './AgentMark.js';
import { SegmentedChoice } from './Choices.js';
import { CloseIcon } from './Icons.js';
import { RelaySteps } from './RelaySteps.js';

const PLAN_CHECK_OPTIONS = [
  { value: 'never', label: 'Never' },
  { value: 'deep', label: 'Deep runs' },
  { value: 'always', label: 'Always' },
] as const;

const PLAN_CHECK_HINTS: Record<PlanCheck, string> = {
  never: 'The team starts right away.',
  deep: 'With quality on Deep, the team waits until you have seen its plan. After a few minutes it starts by itself.',
  always:
    'The team always waits until you have seen its plan. After a few minutes it starts by itself.',
};

interface ModeSheetProps {
  open: boolean;
  intent: ComposerIntent;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  providers: ProviderHealth[];
  councilConfig: CouncilConfig;
  relayConfig: RelayStepConfig[];
  planCheck?: PlanCheck;
  usage?: UsageOverview | null;
  /** The owner's saved teams, shown first. */
  teams?: ReactNode;
  /** The way into the library. */
  library?: ReactNode;
  /** Saves what is chosen here as a team. */
  saveTeam?: ReactNode;
  onClose: () => void;
  onChangeIntent: (intent: ComposerIntent) => void;
  onChangeQuality: (quality: QualityTier) => void;
  onChangeSingleAgent: (agentId: ProviderId) => void;
  onChangeCouncilConfig: (config: CouncilConfig) => void;
  onChangeRelayConfig: (steps: RelayStepConfig[]) => void;
  onChangePlanCheck?: (planCheck: PlanCheck) => void;
}

export function ModeSheet({
  open,
  intent,
  quality,
  selectedAgents,
  providers,
  councilConfig,
  relayConfig,
  planCheck = 'deep',
  usage = null,
  teams,
  library,
  saveTeam,
  onClose,
  onChangeIntent,
  onChangeQuality,
  onChangeSingleAgent,
  onChangeCouncilConfig,
  onChangeRelayConfig,
  onChangePlanCheck,
}: ModeSheetProps) {
  const dialogRef = useSheet(open);

  const available = listAvailableAgents(providers);
  const effectiveRelay = relayConfig.length > 0 ? relayConfig : defaultRelaySteps(available);

  const healthMap = new Map(providers.map((p) => [p.provider, p]));
  const hasLinked = linkedViews(providers).length > 0;
  const singleAgent = selectedAgents[0] ?? (hasLinked ? null : 'claude');
  const readyCount = listReadyProviders(providers).length;
  const teamNeedsMoreProviders = providers.length > 0 && readyCount < 2;
  const teamWords = teamNeedsMoreProviders
    ? hasLinked
      ? 'A team needs two AIs. Link a second model on your Mac'
      : 'Needs two agents that are ready. A single one answers alone'
    : hasLinked
      ? 'The chosen agents plan, write and check together'
      : 'The ready agents plan, write and check together';

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="mode-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="mode-sheet-title" className="sheet-title">
          How should this run?
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        {teams}
        {library}

        <div className="field-group">
          <span className="field-label">Who answers</span>
          <div className="option-grid">
            <button
              type="button"
              aria-pressed={intent === 'auto'}
              className={intent === 'auto' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('auto')}
            >
              <span className="option-card-title">Auto</span>
              <span className="option-card-desc">
                Recommended. Picks the best agent, or the whole team
              </span>
            </button>
            <button
              type="button"
              aria-pressed={intent === 'team'}
              className={intent === 'team' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('team')}
            >
              <span className="option-card-title">Work Together (Team)</span>
              <span className="option-card-desc">{teamWords}</span>
            </button>
            <button
              type="button"
              aria-pressed={intent === 'single'}
              className={intent === 'single' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('single')}
            >
              <span className="option-card-title">Single Model</span>
              <span className="option-card-desc">
                Pick {joinNames(available.map((id) => agentName(id)), 'or')}
              </span>
            </button>
          </div>
        </div>

        {intent === 'team' && teamNeedsMoreProviders && (
          <div className="attachment-warning" role="status">
            {hasLinked
              ? 'A team needs two AIs. Link a second model on your Mac. Until then the one that is there answers alone.'
              : 'Only one agent is ready, so it answers alone. A team needs at least two.'}
          </div>
        )}

        {intent === 'single' && (
          <div className="field-group">
            <span className="field-label">Agent</span>
            <div className="option-grid">
              {inPicker(singleAgent ? [singleAgent] : [], providers).map((id) => {
                const linked = pickerWords(id, providers);
                const health = healthMap.get(id);
                const ready = Boolean(health?.enabled && health.ready) || providers.length === 0;
                const high = highestWarning(usage, id);
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={singleAgent === id}
                    className={
                      singleAgent === id ? 'option-card with-mark active' : 'option-card with-mark'
                    }
                    disabled={linked?.isOut}
                    onClick={() => onChangeSingleAgent(id)}
                  >
                    <AgentMark agentId={id} />
                    <span className="option-card-text">
                      <bdi className="option-card-title">{agentName(id)}</bdi>
                      <span className="option-card-desc">
                        {linked?.long ?? (ready ? 'Ready' : (health?.detail ?? 'Not ready'))}
                        {high && ` · ${toPercent(high.utilization ?? 0)}% of ${high.label} used`}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="field-group">
          <span className="field-label">Several answers</span>
          <div className="option-grid">
            {(['parallel', 'council', 'relay'] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={intent === m}
                className={intent === m ? 'option-card active' : 'option-card'}
                onClick={() => onChangeIntent(m)}
              >
                <span className="option-card-title">{MODE_LABELS[m].label}</span>
                <span className="option-card-desc">{MODE_LABELS[m].desc}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <span className="field-label">Quality</span>
          <SegmentedChoice
            label="Quality"
            options={[
              { value: 'fast', label: 'Fast' },
              { value: 'deep', label: 'Deep' },
            ]}
            value={quality}
            onChange={onChangeQuality}
          />
          {quality === 'deep' && intent === 'council' && selectedAgents.length >= 3 && (
            <div className="attachment-warning">
              With {selectedAgents.length} agents this makes {selectedAgents.length * 2 + 1} calls: a
              draft and a critique from each, and one final answer. It takes longer and uses more of
              your subscriptions.
            </div>
          )}
        </div>

        {(intent === 'auto' || intent === 'team') && onChangePlanCheck && (
          <div className="field-group">
            <span className="field-label">Check the team&apos;s plan first</span>
            <SegmentedChoice
              label="Check the team's plan first"
              options={PLAN_CHECK_OPTIONS}
              value={planCheck}
              onChange={onChangePlanCheck}
            />
            <span className="option-card-desc">{PLAN_CHECK_HINTS[planCheck]}</span>
          </div>
        )}

        {intent === 'council' && (
          <>
            <div className="field-group">
              <span className="field-label">How they judge</span>
              <div className="option-grid">
                {COUNCIL_LENSES.map((lens) => (
                  <button
                    key={lens}
                    type="button"
                    aria-pressed={councilConfig.lens === lens}
                    className={
                      councilConfig.lens === lens ? 'option-card active' : 'option-card'
                    }
                    onClick={() => onChangeCouncilConfig({ ...councilConfig, lens })}
                  >
                    <span className="option-card-title">{LENS_LABELS[lens].label}</span>
                    <span className="option-card-desc">{LENS_LABELS[lens].desc}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="field-group">
              <label htmlFor="moderator-select" className="field-label">
                Who writes the final answer
              </label>
              <select
                id="moderator-select"
                className="field-input"
                value={councilConfig.moderator}
                onChange={(e) =>
                  onChangeCouncilConfig({
                    ...councilConfig,
                    moderator: e.target.value as CouncilConfig['moderator'],
                  })
                }
              >
                <option value="auto">Picked for you</option>
                {available.map((id) => (
                  <option key={id} value={id}>
                    {agentName(id)}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {intent === 'relay' && (
          <RelaySteps steps={effectiveRelay} available={available} onChange={onChangeRelayConfig} />
        )}
      </div>

      <div className="sheet-footer">
        {saveTeam}
        <button type="button" className="btn-primary" onClick={onClose}>
          Done
        </button>
      </div>
    </dialog>
  );
}
