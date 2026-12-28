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
import {
  AGENT_META,
  LENS_LABELS,
  MAX_RELAY_STEPS,
  MODE_LABELS,
  defaultRelaySteps,
  joinNames,
  listAvailableAgents,
  listReadyProviders,
  type ComposerIntent,
} from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { highestWarning, toPercent } from '../lib/usage.js';
import { AgentMark } from './AgentMark.js';
import { SegmentedChoice } from './Choices.js';
import { CloseIcon, PlusIcon, TrashIcon } from './Icons.js';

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

  const moveRelayStep = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= effectiveRelay.length) return;
    const copy = effectiveRelay.slice();
    const a = copy[idx];
    const b = copy[target];
    if (!a || !b) return;
    copy[idx] = b;
    copy[target] = a;
    onChangeRelayConfig(copy);
  };

  const updateRelayStep = (idx: number, patch: Partial<RelayStepConfig>) =>
    onChangeRelayConfig(
      effectiveRelay.map((step, i) => (i === idx ? { ...step, ...patch } : step))
    );

  const removeRelayStep = (idx: number) =>
    onChangeRelayConfig(effectiveRelay.filter((_, i) => i !== idx));

  const addRelayStep = () => {
    const unused = available.find((id) => !effectiveRelay.some((step) => step.agentId === id));
    const agentId = unused ?? available[0] ?? 'claude';
    onChangeRelayConfig([...effectiveRelay, { agentId, role: 'Check' }]);
  };

  const healthMap = new Map(providers.map((p) => [p.provider, p]));
  const singleAgent = selectedAgents[0] ?? 'claude';
  const readyCount = listReadyProviders(providers).length;
  const teamNeedsMoreProviders = providers.length > 0 && readyCount < 2;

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
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close mode sheet">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <div className="field-group">
          <span className="field-label">Ask mode</span>
          <div className="option-grid">
            <button
              type="button"
              aria-pressed={intent === 'auto'}
              className={intent === 'auto' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('auto')}
            >
              <span className="option-card-title">Auto</span>
              <span className="option-card-desc">
                Recommended — routes to the best model or the full team
              </span>
            </button>
            <button
              type="button"
              aria-pressed={intent === 'team'}
              className={intent === 'team' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('team')}
            >
              <span className="option-card-title">Work Together (Team)</span>
              <span className="option-card-desc">
                {teamNeedsMoreProviders
                  ? 'Needs 2+ ready providers — with one, this answers directly'
                  : 'The ready agents plan, write and check together'}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={intent === 'single'}
              className={intent === 'single' ? 'option-card active' : 'option-card'}
              onClick={() => onChangeIntent('single')}
            >
              <span className="option-card-title">Single Model</span>
              <span className="option-card-desc">
                Pick {joinNames(available.map((id) => AGENT_META[id].name), 'or')}
              </span>
            </button>
          </div>
        </div>

        {intent === 'team' && teamNeedsMoreProviders && (
          <div className="attachment-warning" role="status">
            Work Together needs 2+ ready providers. With one connected model, the run answers
            directly instead of starting a multi-agent team.
          </div>
        )}

        {intent === 'single' && (
          <div className="field-group">
            <span className="field-label">Model</span>
            <div className="option-grid">
              {available.map((id) => {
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
                    onClick={() => onChangeSingleAgent(id)}
                  >
                    <AgentMark agentId={id} />
                    <span className="option-card-text">
                      <span className="option-card-title">{AGENT_META[id].name}</span>
                      <span className="option-card-desc">
                        {ready ? 'Ready' : (health?.detail ?? 'Not ready')}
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
          <span className="field-label">Manual modes</span>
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
            label="Quality tier"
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
              <span className="field-label">Council Lens Preset</span>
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
                Synthesis Moderator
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
                <option value="auto">Auto (Healthy Participant)</option>
                {available.map((id) => (
                  <option key={id} value={id}>
                    {AGENT_META[id].name}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {intent === 'relay' && (
          <div className="field-group">
            <span className="field-label">Who does what, from first to last</span>
            <ol className="relay-config-list">
              {effectiveRelay.map((step, idx) => {
                const name = AGENT_META[step.agentId].name;
                const options = available.includes(step.agentId)
                  ? available
                  : [step.agentId, ...available];
                return (
                  <li key={idx} className="relay-config-row">
                    <span className="relay-step-num">{idx + 1}</span>
                    <span className="agent-select">
                      <AgentMark agentId={step.agentId} />
                      <select
                        aria-label={`Step ${idx + 1} agent`}
                        value={step.agentId}
                        onChange={(e) =>
                          updateRelayStep(idx, { agentId: e.target.value as ProviderId })
                        }
                      >
                        {options.map((id) => (
                          <option key={id} value={id}>
                            {AGENT_META[id].name}
                          </option>
                        ))}
                      </select>
                    </span>
                    <input
                      type="text"
                      value={step.role}
                      maxLength={40}
                      aria-label={`Step ${idx + 1} role`}
                      onChange={(e) => updateRelayStep(idx, { role: e.target.value })}
                    />
                    <span className="relay-config-buttons">
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={idx === 0}
                        onClick={() => moveRelayStep(idx, -1)}
                        aria-label={`Move ${name} up`}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={idx === effectiveRelay.length - 1}
                        onClick={() => moveRelayStep(idx, 1)}
                        aria-label={`Move ${name} down`}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={effectiveRelay.length === 1}
                        onClick={() => removeRelayStep(idx)}
                        aria-label={`Remove step ${idx + 1}, ${name}`}
                      >
                        <TrashIcon />
                      </button>
                    </span>
                  </li>
                );
              })}
            </ol>
            {effectiveRelay.length < MAX_RELAY_STEPS && (
              <button type="button" className="btn-secondary" onClick={addRelayStep}>
                <PlusIcon />
                Add a step
              </button>
            )}
          </div>
        )}
      </div>

      <div className="sheet-footer">
        <button type="button" className="btn-primary" onClick={onClose}>
          Done
        </button>
      </div>
    </dialog>
  );
}
