import { formatCount, type describeWorkElsewhere } from '../lib/work.js';
import { WorkIcon } from './Icons.js';

/** What goes on in the conversations that are not open. */
export type WorkElsewhere = ReturnType<typeof describeWorkElsewhere>;

interface WorkButtonProps {
  /** Agents at work in the open conversation. */
  working: number;
  elsewhere: WorkElsewhere;
  onOpen: () => void;
}

function describeWork(working: number, elsewhere: WorkElsewhere): string {
  const here = working > 0 ? `. ${formatCount(working, 'agent')} working` : '';
  if (elsewhere === 'waiting') return `${here}. Another conversation waits for you`;
  if (elsewhere === 'queued') return `${here}. Another conversation waits for a free place`;
  if (elsewhere === null) return here;
  return here ? `${here} here, and more in another conversation` : '. Agents work in another conversation';
}

/**
 * Opens the work screen, and shows how many agents are at work: `2`, `2+` when there are more in
 * another conversation, a dot when there are only those, and `!` when one of them needs the owner.
 * Agents that wait for a free place do not count.
 */
export function WorkButton({ working, elsewhere, onOpen }: WorkButtonProps) {
  const waiting = elsewhere === 'waiting';
  const count = working > 0 ? `${working}${elsewhere === 'working' ? '+' : ''}` : '';
  return (
    <button
      type="button"
      className={working > 0 ? 'icon-btn work-btn live' : 'icon-btn work-btn'}
      onClick={onOpen}
      aria-label={`Who does what${describeWork(working, elsewhere)}`}
    >
      <WorkIcon />
      {waiting || count ? (
        <span className={waiting ? 'work-btn-count waiting' : 'work-btn-count'} aria-hidden="true">
          {waiting ? '!' : count}
        </span>
      ) : (
        elsewhere === 'working' && <span className="work-btn-dot" aria-hidden="true" />
      )}
    </button>
  );
}
