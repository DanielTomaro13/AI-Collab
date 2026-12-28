import {
  MAX_JOB_CHARS,
  MAX_RELAY_STEPS,
  type ProviderId,
  type RelayStepConfig,
} from '../../shared/types.js';
import { AGENT_META } from '../lib/format.js';
import { stepText, withStepText } from '../lib/saved-teams.js';
import { AgentMark } from './AgentMark.js';
import { PlusIcon, TrashIcon } from './Icons.js';

interface RelayStepsProps {
  steps: RelayStepConfig[];
  available: ProviderId[];
  onChange: (steps: RelayStepConfig[]) => void;
}

/** Who does what in a relay, from first to last. */
export function RelaySteps({ steps, available, onChange }: RelayStepsProps) {
  const swap = (idx: number, dir: -1 | 1) => {
    const copy = steps.slice();
    const a = copy[idx];
    const b = copy[idx + dir];
    if (!a || !b) return;
    copy[idx] = b;
    copy[idx + dir] = a;
    onChange(copy);
  };

  const change = (idx: number, next: RelayStepConfig) =>
    onChange(steps.map((step, i) => (i === idx ? next : step)));

  const add = () => {
    const unused = available.find((id) => !steps.some((step) => step.agentId === id));
    onChange([...steps, { agentId: unused ?? available[0] ?? 'claude', role: 'Check' }]);
  };

  return (
    <div className="field-group">
      <span className="field-label">Who does what, from first to last</span>
      <ol className="relay-config-list">
        {steps.map((step, idx) => {
          const name = AGENT_META[step.agentId].name;
          const options = available.includes(step.agentId) ? available : [step.agentId, ...available];
          return (
            <li key={idx} className="relay-config-row">
              <span className="relay-step-num">{idx + 1}</span>
              <span className="agent-select">
                <AgentMark agentId={step.agentId} />
                <select
                  aria-label={`Step ${idx + 1} agent`}
                  value={step.agentId}
                  onChange={(e) => change(idx, { ...step, agentId: e.target.value as ProviderId })}
                >
                  {options.map((id) => (
                    <option key={id} value={id}>
                      {AGENT_META[id].name}
                    </option>
                  ))}
                </select>
              </span>
              <textarea
                rows={2}
                className="job-input"
                value={stepText(step)}
                maxLength={MAX_JOB_CHARS}
                placeholder="What to do in this step"
                aria-label={`Step ${idx + 1} role`}
                onChange={(e) => change(idx, withStepText(step, e.target.value))}
              />
              <span className="relay-config-buttons">
                <button
                  type="button"
                  className="icon-btn"
                  disabled={idx === 0}
                  onClick={() => swap(idx, -1)}
                  aria-label={`Move ${name} up`}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={idx === steps.length - 1}
                  onClick={() => swap(idx, 1)}
                  aria-label={`Move ${name} down`}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={steps.length === 1}
                  onClick={() => onChange(steps.filter((_, i) => i !== idx))}
                  aria-label={`Remove step ${idx + 1}, ${name}`}
                >
                  <TrashIcon />
                </button>
              </span>
            </li>
          );
        })}
      </ol>
      {steps.length < MAX_RELAY_STEPS && (
        <button type="button" className="btn-secondary" onClick={add}>
          <PlusIcon />
          Add a step
        </button>
      )}
    </div>
  );
}
