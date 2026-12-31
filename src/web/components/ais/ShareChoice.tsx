import type { ProviderId } from '../../../shared/types.js';
import type { UsageOverview } from '../../../shared/usage.js';
import { agentName } from '../../../shared/wording.js';
import type { WorkShare } from '../../../shared/workload.js';
import { highestWarning } from '../../lib/usage.js';
import { SegmentedChoice } from '../Choices.js';

const SHARE_OPTIONS: ReadonlyArray<{ value: WorkShare; label: string }> = [
  { value: 'less', label: 'Less' },
  { value: 'normal', label: 'Normal' },
  { value: 'more', label: 'More' },
];

/** How much one AI should do, on its page and in "Who does what". */
export function ShareChoice({
  agent,
  share = 'normal',
  usage,
  onChange,
}: {
  agent: ProviderId;
  share?: WorkShare;
  usage: UsageOverview | null;
  onChange: (share: WorkShare) => void;
}) {
  return (
    <>
      {highestWarning(usage, agent) !== null && share !== 'less' && (
        <span className="option-card-desc">A limit is nearly used up. With “Less” it lasts longer.</span>
      )}
      <SegmentedChoice
        label={`How much work ${agentName(agent)} gets`}
        options={SHARE_OPTIONS}
        value={share}
        onChange={onChange}
      />
    </>
  );
}
