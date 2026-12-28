import type { RunRecord } from '../../shared/types.js';
import { describeStandIns } from '../lib/format.js';

/** Says in every way of working why an agent the owner expected does not answer. */
export function StandInLine({ run }: { run: RunRecord }) {
  const text = describeStandIns(run);
  return text ? (
    <p className="stand-in-line" role="status">
      {text}
    </p>
  ) : null;
}
