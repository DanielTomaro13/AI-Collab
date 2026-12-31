import { agentName } from '../../shared/wording.js';
import { agentKey } from '../lib/format.js';
import {
  cssVars,
  describeAmounts,
  formatAmount,
  valueOf,
  type AgentAmount,
  type Measure,
} from '../lib/work.js';
import { AgentMark } from './AgentMark.js';
import { SegmentedChoice } from './Choices.js';
import { AiDoor } from './ais/AiDoor.js';

const MEASURE_OPTIONS: ReadonlyArray<{ value: Measure; label: string }> = [
  { value: 'time', label: 'Time' },
  { value: 'text', label: 'Text written' },
  { value: 'steps', label: 'Steps' },
];

export function MeasureChoice({
  value,
  onChange,
}: {
  value: Measure;
  onChange: (measure: Measure) => void;
}) {
  return (
    <SegmentedChoice
      label="What to compare"
      options={MEASURE_OPTIONS}
      value={value}
      onChange={onChange}
    />
  );
}

interface WorkAmountsProps<T extends AgentAmount> {
  amounts: T[];
  measure: Measure;
  /** More about an agent, below its bar. */
  describe?: (amount: T) => string | null;
}

/** How much each agent did: bars that start at the same line, with the figures in words above them. */
export function WorkAmounts<T extends AgentAmount>({
  amounts,
  measure,
  describe,
}: WorkAmountsProps<T>) {
  const total = amounts.reduce((n, a) => n + valueOf(a, measure), 0);
  const most = Math.max(1, ...amounts.map((a) => valueOf(a, measure)));
  const sentence = describeAmounts(amounts, measure);
  return (
    <>
      {sentence && <p className="work-sentence">{sentence}</p>}
      <ul className="work-amounts">
        {amounts.map((amount) => {
          const value = valueOf(amount, measure);
          const more = describe?.(amount);
          return (
            <li key={amount.agentId} data-agent={agentKey(amount.agentId)}>
              <span className="work-amount-head">
                <AiDoor agent={amount.agentId}>
                  <AgentMark agentId={amount.agentId} size={24} />
                  <span className="agent-name-tag">{agentName(amount.agentId)}</span>
                </AiDoor>
                <span className="work-amount-share">
                  {total > 0 ? `${Math.round((value / total) * 100)}%` : ''}
                </span>
                <span className="work-amount-value">{formatAmount(value, measure)}</span>
              </span>
              <span className="work-amount-track" aria-hidden="true">
                <span className="work-amount-bar" style={cssVars({ to: value / most })} />
              </span>
              {more && <span className="option-card-desc">{more}</span>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
