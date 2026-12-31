import type { UsageWindow } from '../../shared/usage.js';
import { formatReset, isHigh, isOutdated, toPercent } from '../lib/usage.js';
import { WarningIcon } from './Icons.js';

/** How full one limit of a subscription is, and when it starts again. */
export function UsageMeter({ name, window }: { name: string; window: UsageWindow }) {
  const outdated = isOutdated(window);
  const percent = window.utilization === null || outdated ? null : toPercent(window.utilization);
  const high = isHigh(window);
  if (percent === null && window.resetsAtMs === null) return null;

  return (
    <div className={high ? 'usage-meter high' : 'usage-meter'}>
      <div className="usage-meter-head">
        <span>{window.label}</span>
        {percent !== null && (
          <span className="usage-meter-value">
            {high && <WarningIcon size={13} />}
            {percent}% used
          </span>
        )}
      </div>
      {percent !== null && (
        <progress
          className="usage-bar"
          value={percent}
          max={100}
          aria-label={`${name}, ${window.label}`}
        />
      )}
      {window.resetsAtMs !== null && (
        <span className="option-card-desc">
          {outdated ? 'Started again at' : 'Resets'} {formatReset(window.resetsAtMs)}
        </span>
      )}
    </div>
  );
}
