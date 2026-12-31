import { useContext, useMemo } from 'react';
import { countThings } from '../../../shared/memory.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { forWhom } from '../../lib/memory.js';
import { useKeptOpen } from '../../lib/use-kept-open.js';
import { ChevronIcon } from '../Icons.js';
import { AddLine } from './AddLine.js';
import { Fill } from './Fill.js';
import { GoesAlong } from './GoesAlong.js';
import { LineList, useReadingPlace, type OpenThread } from './LineList.js';
import { NotThere } from './NotThere.js';

export interface MemoryOfAiProps {
  agent: ProviderId;
  /** The open conversation, for what goes along with the next question. Null while there is none. */
  threadId: string | null;
  /** For whom a line can be. */
  providers: ProviderHealth[];
  /** To the page "Remembered", where the lines for all AIs are. */
  onShowAll: () => void;
  /** To the conversation, and to the message in it, that a line comes from. */
  onOpenThread: OpenThread;
}

/** On the page of an AI: what it remembers. The lines are in `MemoryHere`. */
export function MemoryOfAi(props: MemoryOfAiProps) {
  const { loaded, online } = useContext(MemoryHere);
  // The page itself says that the Mac cannot be reached.
  if (!loaded && !online) return null;
  return (
    <section className="settings-card memory-of-ai" aria-label="What it remembers">
      <h3 className="card-heading">What it remembers</h3>
      {loaded ? <Lines {...props} /> : <NotThere />}
      <GoesAlong agent={props.agent} threadId={props.threadId} />
    </section>
  );
}

function Lines({ agent, providers, onShowAll, onOpenThread }: MemoryOfAiProps) {
  const { view } = useContext(MemoryHere);
  const name = agentName(agent);
  const own = useMemo(() => view.lines.filter((line) => line.agent === agent), [view.lines, agent]);
  const forAll = view.lines.filter((line) => line.agent === null).length;
  const kept = useKeptOpen(own);
  const { placeRef, onClosed } = useReadingPlace(own.length);
  return (
    <div ref={placeRef} className="memory-section" tabIndex={-1}>
      <Fill lines={view.lines} agent={agent} />
      {kept.shown.length === 0 ? (
        <p className="option-card-desc">
          Nothing only for <bdi>{name}</bdi> yet. For example: Keep it short.
        </p>
      ) : (
        <>
          <h4>{forWhom(agent)}</h4>
          <LineList lines={kept.shown} kept={kept} providers={providers} onOpenThread={onOpenThread} onClosed={onClosed} />
        </>
      )}
      <button type="button" className="memory-for-all" onClick={onShowAll}>
        <span className="option-card-text">
          <span className="option-card-title">{forWhom(null)}</span>
          <span className="option-card-desc">{forAll > 0 ? countThings(forAll) : 'Nothing yet'}</span>
        </span>
        <ChevronIcon size={16} className="memory-line-go" />
      </button>
      <AddLine agent={agent} providers={providers} />
    </div>
  );
}
