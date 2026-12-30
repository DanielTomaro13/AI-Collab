import { useEffect, useRef, useState } from 'react';
import type { ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { ActiveStep } from '../../shared/workload.js';
import { api } from '../lib/api.js';
import { agentMeta } from '../lib/format.js';
import { describeAssignError, formatCount, type Helper } from '../lib/work.js';
import { AgentMark } from './AgentMark.js';

interface WorkActionsProps {
  runId: string;
  agentId: ProviderId;
  /** Set for a part of a team plan: only those can be handed over. */
  part: { id: string; title: string } | null;
  state: ActiveStep['state'];
  /** What it writes now, so that nothing else the agent does is stopped. */
  messageId?: string | null;
  /** Words written so far, when they are known. */
  words?: number;
  helpers: Helper[];
  onToast: (msg: string) => void;
  onDone?: () => void;
}

type Asking = { what: 'who' } | { what: 'give'; to: ProviderId } | { what: 'stop' };

/** Hand a part to somebody else or stop it. Asks first when somebody is at work on it. */
export function WorkActions({
  runId,
  agentId,
  part,
  state,
  messageId,
  words = 0,
  helpers,
  onToast,
  onDone,
}: WorkActionsProps) {
  const [asking, setAsking] = useState<Asking | null>(null);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const shown = useRef(asking);

  // The button that was tapped is gone, so the focus goes to what replaced it.
  useEffect(() => {
    if (shown.current === asking) return;
    shown.current = asking;
    const box = boxRef.current;
    (asking ? box : box?.querySelector('button'))?.focus({ preventScroll: true });
  }, [asking]);

  const { name } = agentMeta(agentId);
  const working = state === 'working';
  const canStop = state !== 'waiting';
  const canGive = part !== null && helpers.length > 0;
  if (!canGive && !canStop) return null;

  /** Runs an action that tells in words what came of it. */
  const act = async (action: () => Promise<string>, failed: (err: unknown) => string) => {
    setBusy(true);
    try {
      onToast(await action());
      onDone?.();
    } catch (err) {
      onToast(failed(err));
    } finally {
      setBusy(false);
      setAsking(null);
    }
  };

  const give = (to: ProviderId) =>
    act(async () => {
      await api.assignWork(runId, part!.id, to);
      const taker = agentName(to);
      if (!working) return `${taker} will do “${part!.title}”.`;
      const mayWait = helpers.some((helper) => helper.agentId === to && helper.busy);
      return `${taker} takes over “${part!.title}”${mayWait ? ' as soon as a place is free' : ''}.`;
    }, describeAssignError);

  const stop = () =>
    act(
      async () => {
        const { cancelled } = await api.stopRun(runId, agentId, messageId);
        if (cancelled === false) return `${name} was already through.`;
        return part ? `${name} stopped working on “${part.title}”.` : `${name} stopped.`;
      },
      () => `Could not stop ${name}. Try again.`,
    );

  if (!asking) {
    return (
      <div className="work-actions" ref={boxRef}>
        {canGive && (
          <button
            type="button"
            className="pill-btn"
            aria-label={`Give to another agent: “${part.title}”`}
            onClick={() => setAsking({ what: 'who' })}
          >
            Give to…
          </button>
        )}
        {canStop && (
          <button
            type="button"
            className="pill-btn"
            aria-label={part ? `Stop ${name}: “${part.title}”` : `Stop ${name}`}
            onClick={() => setAsking({ what: 'stop' })}
          >
            Stop
          </button>
        )}
      </div>
    );
  }

  const soFar =
    words > 0 ? `the ${formatCount(words, 'word')} ${name} wrote so far` : `what ${name} wrote so far`;
  const without = working ? soFar : 'it';
  const question = {
    who: `Who should do “${part?.title}”?`,
    give: asking.what === 'give' ? `Give “${part?.title}” to ${agentName(asking.to)}?` : '',
    stop: part ? `Stop ${name} working on “${part.title}”?` : `Stop ${name}?`,
  }[asking.what];

  return (
    <div className="work-question" role="group" aria-label={question} tabIndex={-1} ref={boxRef}>
      <p className="option-card-title">{question}</p>
      {asking.what === 'who' && (
        <div className="work-helpers">
          {helpers.map((helper) => (
            <button
              key={helper.agentId}
              type="button"
              className="work-helper"
              disabled={busy}
              onClick={() =>
                working ? setAsking({ what: 'give', to: helper.agentId }) : void give(helper.agentId)
              }
            >
              <AgentMark agentId={helper.agentId} size={24} />
              <span className="work-helper-text">
                <span className="agent-name-tag">{agentName(helper.agentId)}</span>
                <span className="option-card-desc">{helper.note}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {asking.what === 'give' && (
        <p className="option-card-desc">
          {name} stops. {agentName(asking.to)} gets {soFar} and finishes the part.
        </p>
      )}
      {asking.what === 'stop' && (
        <p className="option-card-desc">
          {part
            ? `The team goes on without ${without}. Another agent may take the part over.`
            : working
              ? 'The text so far stays, but it will not be finished.'
              : 'Nothing is written yet.'}
        </p>
      )}
      <div className="work-actions">
        {asking.what === 'give' && (
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => void give(asking.to)}
          >
            Give it to {agentName(asking.to)}
          </button>
        )}
        {asking.what === 'stop' && (
          <button type="button" className="btn-danger" disabled={busy} onClick={() => void stop()}>
            {part ? 'Stop this part' : `Stop ${name}`}
          </button>
        )}
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => setAsking(null)}
        >
          {asking.what === 'stop' ? 'Let it go on' : `Leave it with ${name}`}
        </button>
      </div>
    </div>
  );
}
