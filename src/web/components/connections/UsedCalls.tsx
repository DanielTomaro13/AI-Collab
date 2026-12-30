import { createContext, useContext, useState } from 'react';
import type { ToolActivity } from '../../../shared/access.js';
import type { ToolCallDetail, ToolCallView } from '../../../shared/connections.js';
import { formatMoment, joinNames } from '../../../shared/wording.js';
import { connectionsApi } from '../../lib/api-connections.js';
import { describeCall, isOver, reasonOf } from '../../lib/tool-calls.js';
import { BlockedIcon, ChevronIcon, PlugIcon } from '../Icons.js';

/** The steps of the open conversation in connections, for the lines below its answers. */
export const ToolCallsHere = createContext<readonly ToolCallView[]>([]);

const SHOWN = 4;

/**
 * The steps of a message in connections, the oldest first, and what was saved with it of steps that the Mac did not say.
 * The Mac also knows those that no answer could note down, because the app ended in the middle of them.
 */
export function useCallsOf(messageId: string, activity: readonly ToolActivity[]): { calls: ToolCallView[]; unknown: ToolActivity[] } {
  const calls = useContext(ToolCallsHere).filter((call) => call.messageId === messageId);
  return {
    // The card of a question, or the line at the agent's name, says it until then.
    calls: calls.filter(isOver),
    unknown: activity.filter(({ callId }) => !calls.some(({ id }) => id === callId)),
  };
}

/** Below an answer: each step in a connection, with what was sent and what came back behind it. */
export function UsedCalls({ calls, unknown }: ReturnType<typeof useCallsOf>) {
  const lines = [
    ...calls.map((call) => <UsedCall key={call.id} call={call} />),
    ...unknown.map((one, i) => <UnknownCall key={i} activity={one} />),
  ];
  if (lines.length <= SHOWN) return lines;
  const names = joinNames([...new Set(calls.map((call) => call.connection))]);
  return (
    <details className="used-details used-calls">
      <summary>
        <PlugIcon size={14} />
        <span>
          {lines.length} steps{names && ` in ${names}`}
        </span>
        <ChevronIcon size={14} className="chevron" />
      </summary>
      {lines}
    </details>
  );
}

/** Without the Mac there is only what was saved with the answer. */
function UnknownCall({ activity: { detail, outcome } }: { activity: ToolActivity }) {
  const what = detail ?? 'a connection';
  return (
    <p className={outcome === 'used' ? 'used-line' : 'used-line refused'}>
      {outcome === 'used' ? <PlugIcon size={14} /> : <BlockedIcon size={14} />}
      <span>{outcome === 'used' ? what : `Not done: ${what}`}</span>
    </p>
  );
}

function UsedCall({ call }: { call: ToolCallView }) {
  const [detail, setDetail] = useState<ToolCallDetail | 'failed' | null>(null);
  const load = () => {
    setDetail(null);
    void connectionsApi.call(call.id).then(setDetail, () => setDetail('failed'));
  };
  const isDone = call.state === 'done';
  return (
    <details className="used-details used-call" onToggle={(e) => e.currentTarget.open && (detail === null || detail === 'failed') && load()}>
      <summary className={isDone ? undefined : 'refused'}>
        {isDone ? <PlugIcon size={14} /> : <BlockedIcon size={14} />}
        <span>{describeCall(call)}</span>
        <ChevronIcon size={14} className="chevron" />
      </summary>
      <div className="used-call-body">
        {detail === null ? (
          <p role="status">Loading…</p>
        ) : detail === 'failed' ? (
          <p role="status">
            Could not get this from your Mac.{' '}
            <button type="button" className="pill-btn" onClick={load}>
              Try again
            </button>
          </p>
        ) : (
          <Detail call={detail} onLooked={load} />
        )}
      </div>
    </details>
  );
}

function whoDecided({ askedAt, decidedBy, decidedOn, decidedAt, state, reason }: ToolCallDetail): string {
  if (decidedBy === 'owner' && decidedAt) {
    const what = reason === 'said_no' ? 'You said no' : 'You said yes';
    return `${what} at ${formatMoment(decidedAt)}${decidedOn ? ` on ${decidedOn}` : ''}.`;
  }
  return state === 'done' ? `It ran at ${formatMoment(askedAt)}, without asking you.` : `Asked for at ${formatMoment(askedAt)}.`;
}

/** A scheduled task leaves out the same change until the owner knows whether it was made. */
function Looked({ call, onLooked }: { call: ToolCallDetail; onLooked: () => void }) {
  const [state, setState] = useState<'busy' | 'failed' | null>(null);
  return (
    <div className="used-call-looked">
      <p>Until then the scheduled task leaves out the same step.</p>
      <button
        type="button"
        className="btn-secondary"
        disabled={state === 'busy'}
        onClick={() => {
          setState('busy');
          void connectionsApi.looked(call.id).then(onLooked, () => setState('failed'));
        }}
      >
        I have looked. It may do it again
      </button>
      {state === 'failed' && <p role="alert">That did not work. Try again.</p>}
    </div>
  );
}

/** Everything as plain text: what a service sends back could look like anything else otherwise. */
function Detail({ call, onLooked }: { call: ToolCallDetail; onLooked: () => void }) {
  const { connection, args, result, resultChars, words, reason } = call;
  const problem = reasonOf(call);
  return (
    <>
      <p>{whoDecided(call)}</p>
      {problem && reason !== 'said_no' && <p>{problem}</p>}
      {call.holdsTask && <Looked call={call} onLooked={onLooked} />}
      {reason === 'said_no' && words && <p>You wrote: “{words}”</p>}
      {args.length > 0 && (
        <dl className="used-call-args">
          {args.map(([name, value], i) => (
            <div key={`${i} ${name}`}>
              <dt>
                <bdi>{name}</bdi>
              </dt>
              <dd dir="auto">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {result !== null ? (
        <>
          <p>This came from {connection}. It may be wrong.</p>
          <div className="used-call-result" dir="auto" tabIndex={0} role="group" aria-label={`What ${connection} sent back`}>
            {result || '(nothing)'}
          </div>
        </>
      ) : (
        resultChars !== null && <p>What came back was removed after 90 days.</p>
      )}
    </>
  );
}
