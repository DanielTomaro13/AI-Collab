import { CONNECT_COMMAND } from '../../lib/connections.js';
import type { TaskConnections } from '../../lib/task-connections.js';
import { SwitchRow } from '../Choices.js';
import { PlugIcon } from '../Icons.js';

interface ConnectionChoiceProps extends TaskConnections {
  onChange: (ids: string[]) => void;
}

/** Which connections a task uses, below its folder. Nothing while there is none that could be of use. */
export function ConnectionChoice({ rows, notes, isForMac, onChange }: ConnectionChoiceProps) {
  if (rows.length === 0) return null;
  const chosen = rows.filter(({ isOn }) => isOn).map(({ id }) => id);
  return (
    <section className="connection-switches" aria-label="Connections">
      <h3 className="field-label">Connections</h3>
      {rows.map(({ id, name, hint, isOn, isMissing }) => (
        <SwitchRow
          key={id}
          title={name}
          hint={hint}
          icon={<PlugIcon size={20} />}
          checked={isOn}
          disabled={isMissing && !isOn}
          onChange={(wanted) => onChange(wanted ? [...chosen, id] : chosen.filter((one) => one !== id))}
        />
      ))}
      {isForMac && (
        <p className="option-card-desc">
          A task only uses what runs without asking. You choose that on your Mac, with <code>{CONNECT_COMMAND}</code>.
        </p>
      )}
      {notes.map((line) => (
        <p key={line} className="option-card-desc">
          {line}
        </p>
      ))}
    </section>
  );
}
