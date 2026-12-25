import { useEffect, useRef } from 'react';
import {
  COUNCIL_LENSES,
  PROVIDER_IDS,
  RUN_MODES,
  type CouncilConfig,
  type ProviderId,
  type QualityTier,
  type RelayStepConfig,
  type RunMode,
} from '../../shared/types.js';
import { AGENT_META, LENS_LABELS, MODE_LABELS } from '../lib/format.js';
import { CloseIcon } from './Icons.js';

interface ModeSheetProps {
  open: boolean;
  mode: RunMode;
  quality: QualityTier;
  selectedAgents: ProviderId[];
  councilConfig: CouncilConfig;
  relayConfig: RelayStepConfig[];
  onClose: () => void;
  onChangeMode: (mode: RunMode) => void;
  onChangeQuality: (quality: QualityTier) => void;
  onChangeCouncilConfig: (config: CouncilConfig) => void;
  onChangeRelayConfig: (steps: RelayStepConfig[]) => void;
}

export function ModeSheet({
  open,
  mode,
  quality,
  selectedAgents,
  councilConfig,
  relayConfig,
  onClose,
  onChangeMode,
  onChangeQuality,
  onChangeCouncilConfig,
  onChangeRelayConfig,
}: ModeSheetProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const effectiveRelay: RelayStepConfig[] =
    relayConfig.length > 0
      ? relayConfig
      : [
          { agentId: 'antigravity', role: 'Draft' },
          { agentId: 'claude', role: 'Critique' },
          { agentId: 'grok', role: 'Refine' },
        ];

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

  const updateRelayRole = (idx: number, role: string) => {
    const copy = effectiveRelay.map((step, i) => (i === idx ? { ...step, role } : step));
    onChangeRelayConfig(copy);
  };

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
          Collaboration Mode
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close mode sheet">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        {/* Mode Picker */}
        <div className="field-group">
          <span className="field-label">Mode</span>
          <div className="option-grid">
            {RUN_MODES.map((m) => (
              <button
                key={m}
                type="button"
                className={mode === m ? 'option-card active' : 'option-card'}
                onClick={() => onChangeMode(m)}
              >
                <span className="option-card-title">{MODE_LABELS[m].label}</span>
                <span className="option-card-desc">{MODE_LABELS[m].desc}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Fast | Deep Quality Toggle */}
        <div className="field-group">
          <span className="field-label">Effort &amp; Speed</span>
          <div className="segmented-control" role="radiogroup" aria-label="Quality tier">
            <button
              type="button"
              role="radio"
              aria-checked={quality === 'fast'}
              className={quality === 'fast' ? 'segmented-btn active' : 'segmented-btn'}
              onClick={() => onChangeQuality('fast')}
            >
              Fast
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={quality === 'deep'}
              className={quality === 'deep' ? 'segmented-btn active' : 'segmented-btn'}
              onClick={() => onChangeQuality('deep')}
            >
              Deep
            </button>
          </div>
          {quality === 'deep' && mode === 'council' && selectedAgents.length >= 3 && (
            <div className="attachment-warning">
              Deep 3-agent Council runs 7 model calls (3 drafts + 3 critiques + 1 synthesis) and uses
              more quota/time.
            </div>
          )}
        </div>

        {/* Council Options */}
        {mode === 'council' && (
          <>
            <div className="field-group">
              <span className="field-label">Council Lens Preset</span>
              <div className="option-grid">
                {COUNCIL_LENSES.map((lens) => (
                  <button
                    key={lens}
                    type="button"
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
                {PROVIDER_IDS.map((id) => (
                  <option key={id} value={id}>
                    {AGENT_META[id].name}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {/* Relay Handoff Order */}
        {mode === 'relay' && (
          <div className="field-group">
            <span className="field-label">Relay Handoff Order (1 → 2 → 3)</span>
            <div className="option-grid">
              {effectiveRelay.map((step, idx) => (
                <div key={`${step.agentId}-${idx}`} className="relay-config-row">
                  <span className="relay-step-num">{idx + 1}</span>
                  <span className="agent-name-tag">{AGENT_META[step.agentId].shortName}</span>
                  <input
                    type="text"
                    value={step.role}
                    maxLength={40}
                    aria-label={`Step ${idx + 1} role`}
                    onChange={(e) => updateRelayRole(idx, e.target.value)}
                  />
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    disabled={idx === 0}
                    onClick={() => moveRelayStep(idx, -1)}
                    aria-label={`Move ${AGENT_META[step.agentId].name} up`}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    disabled={idx === effectiveRelay.length - 1}
                    onClick={() => moveRelayStep(idx, 1)}
                    aria-label={`Move ${AGENT_META[step.agentId].name} down`}
                  >
                    ↓
                  </button>
                </div>
              ))}
            </div>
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
