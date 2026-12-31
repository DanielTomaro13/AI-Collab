import { useContext, useEffect, useState } from 'react';
import type { GoesAlong as WhatGoesAlong } from '../../../shared/memory.js';
import type { ProviderId } from '../../../shared/types.js';
import { MemoryHere } from '../../lib/ais-context.js';
import { memoryApi } from '../../lib/api-memory.js';
import { sayLeftOut } from '../../lib/memory.js';
import { WorkspaceHere } from '../../lib/use-workspaces.js';
import { ChevronIcon } from '../Icons.js';

interface GoesAlongProps {
  agent: ProviderId;
  /** The open conversation. Null: as for a new one. */
  threadId: string | null;
}

/** Folded: the texts that one AI gets with the next question, word for word. */
export function GoesAlong(props: GoesAlongProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="fold goes-along" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        What goes along with the next question
        <ChevronIcon className="chevron" />
      </summary>
      <div className="fold-body">{open && <Texts {...props} />}</div>
    </details>
  );
}

function Texts({ agent, threadId }: GoesAlongProps) {
  const { view, online } = useContext(MemoryHere);
  const { switched } = useContext(WorkspaceHere);
  /** The switch of the open conversation is known here at once. */
  const staysOut = threadId !== null && switched?.isOn === true && !switched.knowsYou;
  const [found, setFound] = useState<WhatGoesAlong | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!online) return;
    let isOver = false;
    memoryApi.goesAlong(agent, threadId).then(
      (answer) => {
        if (isOver) return;
        setFound(staysOut ? { ...answer, staysOut } : answer);
        setFailed(false);
      },
      () => {
        if (!isOver) setFailed(true);
      },
    );
    return () => {
      isOver = true;
    };
    // Whatever changed in the memory changes these texts too.
  }, [agent, threadId, view.lines, online, tries, staysOut]);

  if (failed || (!online && !found)) {
    return (
      <div className="settings-row" role="status">
        <span className="option-card-desc">{online ? 'Could not load this.' : 'Needs your Mac.'}</span>
        {online && (
          <button type="button" className="pill-btn" onClick={() => setTries(tries + 1)}>
            Try again
          </button>
        )}
      </div>
    );
  }
  if (!found) return <p className="option-card-desc">Loading…</p>;

  const leftOut = sayLeftOut(found.leftOut, agent);
  return (
    <>
      <p className="option-card-desc">{threadId ? 'In the conversation that is open now.' : 'In a new conversation.'}</p>
      {found.parts.map(({ title, text }) => (
        <section key={title}>
          <h4>{title}</h4>
          <pre className="goes-along-text">{text}</pre>
        </section>
      ))}
      {found.staysOut && <p>What they know about you stays out here.</p>}
      {found.parts.length === 0 && <p>Nothing that you wrote down goes along.</p>}
      {leftOut && <p>{leftOut}</p>}
      <p className="option-card-desc">
        {found.parts.length > 0 ? 'Besides, it gets' : 'It gets'} your question, the newest messages of the conversation, and
        the rules of the app for the form of an answer.
      </p>
    </>
  );
}
