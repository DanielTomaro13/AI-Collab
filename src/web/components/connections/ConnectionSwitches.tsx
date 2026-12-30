import { useEffect, useRef, useState } from 'react';
import type { ConnectionView } from '../../../shared/connections.js';
import type { ScheduledTask } from '../../../shared/schedules.js';
import type { ProviderId } from '../../../shared/types.js';
import { nameAgents } from '../../../shared/wording.js';
import {
  describeAlways,
  describeAsking,
  describeState,
  describeTooMany,
  describeUnable,
  describeWithout,
} from '../../lib/connections.js';
import { sayTaskHere } from '../../lib/task-connections.js';
import { isUsable, type ConnectionsState } from '../../lib/use-connections.js';
import { whyNoYes } from '../../lib/yes.js';
import { SwitchRow } from '../Choices.js';
import { PlugIcon } from '../Icons.js';

interface ConnectionSwitchesProps {
  connections: ConnectionsState;
  /** The agents that may answer the next message. */
  agents: ProviderId[];
  /** The scheduled task whose conversation this is. */
  task?: Pick<ScheduledTask, 'title' | 'connections'>;
  onOpenPane: () => void;
  onToast: (msg: string) => void;
}

function hintOf(connection: ConnectionView): string {
  if (!isUsable(connection)) return describeState(connection);
  if (connection.agents.length === 0) return 'No agent may use it. That is set on your Mac.';
  return `${nameAgents(connection.agents)} · ${describeAsking(connection)}`;
}

/** In "What agents can use here", below the folder. Nothing while nothing is connected. */
export function ConnectionSwitches({ connections: state, agents, task, onOpenPane, onToast }: ConnectionSwitchesProps) {
  const [changing, setChanging] = useState<string | null>(null);
  /** How often the owner tried without a device that can say yes. */
  const [mustSetUp, setMustSetUp] = useState(0);
  const setUpRef = useRef<HTMLDivElement | null>(null);
  // Below several connections it would be out of sight, and the switch would seem to do nothing.
  useEffect(() => {
    setUpRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [mustSetUp]);
  const { overview, on, isOnHere, switchOn, switchOff } = state;
  if (!overview || overview.connections.length === 0) return null;

  const canUse = agents.filter((id) => overview.agents[id] === 'yes');
  const notes = [
    ...(task ? sayTaskHere(task, on) : []),
    ...on.flatMap(describeAlways),
    ...on.flatMap((one) => describeWithout(one, agents, overview)),
    ...(on.length > 0 ? describeUnable(agents, overview) : []),
    ...(on.length > 0 && canUse.length > 1 ? ['When several agents answer the same question, they only look things up.'] : []),
  ];
  const tooMany = describeTooMany(on);

  const change = (id: string, wanted: boolean) => {
    if (wanted && !overview.yesKey) {
      setMustSetUp((times) => times + 1);
      return;
    }
    setChanging(id);
    void (wanted ? switchOn(id) : switchOff(id))
      .then((problem) => problem && onToast(problem))
      .finally(() => setChanging(null));
  };

  return (
    <section className="connection-switches" aria-label="Connections">
      <h3 className="field-label">Connections</h3>
      {overview.connections.map((one) => (
        <SwitchRow
          key={one.id}
          title={one.name}
          hint={hintOf(one)}
          icon={<PlugIcon size={20} />}
          checked={isUsable(one) && isOnHere(one)}
          disabled={!isUsable(one) || changing !== null}
          onChange={(wanted) => change(one.id, wanted)}
        />
      ))}
      {mustSetUp > 0 && !overview.yesKey && (
        <div ref={setUpRef} className="notice-box question-setup" role="status">
          <span>{whyNoYes() ?? 'First let this device say yes. It takes a minute at your Mac.'}</span>
          {whyNoYes() === null && (
            <button type="button" className="btn-secondary" onClick={onOpenPane}>
              Set this device up
            </button>
          )}
        </div>
      )}
      {tooMany && <p className="notice-box">{tooMany}</p>}
      {notes.map((line) => (
        <p key={line} className="option-card-desc">
          {line}
        </p>
      ))}
    </section>
  );
}
