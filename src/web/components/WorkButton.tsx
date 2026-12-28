import { formatCount } from '../lib/work.js';
import { WorkIcon } from './Icons.js';

interface WorkButtonProps {
  working: number;
  elsewhere: boolean;
  onOpen: () => void;
}

/** Opens the work screen, and shows how many agents are at work. */
export function WorkButton({ working, elsewhere, onOpen }: WorkButtonProps) {
  const news =
    working > 0
      ? `. ${formatCount(working, 'agent')} working`
      : elsewhere
        ? '. Agents work in another conversation'
        : '';
  return (
    <button
      type="button"
      className={working > 0 ? 'icon-btn work-btn live' : 'icon-btn work-btn'}
      onClick={onOpen}
      aria-label={`Who does what${news}`}
    >
      <WorkIcon />
      {working > 0 ? (
        <span className="work-btn-count" aria-hidden="true">
          {working}
        </span>
      ) : (
        elsewhere && <span className="work-btn-dot" aria-hidden="true" />
      )}
    </button>
  );
}
