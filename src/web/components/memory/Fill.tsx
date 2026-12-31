import { MEMORY_LIMITS, type MemoryLine } from '../../../shared/memory.js';
import type { ProviderId } from '../../../shared/types.js';
import { fillOf } from '../../lib/memory.js';

/** How full the memory is, once that begins to matter. `agent`: only of this one. */
export function Fill({ lines, agent }: { lines: MemoryLine[]; agent?: ProviderId }) {
  const fill = fillOf(lines, agent);
  if (!fill) return null;
  return (
    <div className="usage-meter high">
      <span className="memory-fill">{fill.words}</span>
      <progress className="usage-bar" value={fill.chars} max={MEMORY_LIMITS.perAi} aria-label="How full the memory is" />
    </div>
  );
}
