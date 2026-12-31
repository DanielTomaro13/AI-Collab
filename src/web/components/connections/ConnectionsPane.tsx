import { useEffect, useId, useRef, useState } from 'react';
import { sayTasksPause } from '../../../shared/connection-words.js';
import { isToolOn, type ConnectionsOverview, type ConnectionView, type LowerBody, type ToolRule, type ToolView } from '../../../shared/connections.js';
import type { ScheduleView } from '../../../shared/schedules.js';
import { agentName, nameAgents } from '../../../shared/wording.js';
import { CONNECT_COMMAND, describeNews, describeState, describeTools } from '../../lib/connections.js';
import { isUsable, type ConnectionsState } from '../../lib/use-connections.js';
import { faceWords } from '../../lib/yes.js';
import { AgentMark } from '../AgentMark.js';
import { AiDoor } from '../ais/AiDoor.js';
import { ConfirmButton } from '../ConfirmButton.js';
import { CheckIcon, ChevronIcon, PlugIcon } from '../Icons.js';
import { SecondTap } from '../SecondTap.js';
import { AddSkill } from './AddSkill.js';
import { CommandLine } from './CommandLine.js';
import { SetUpYes } from './SetUpYes.js';

interface ConnectionsPaneProps {
  connections: ConnectionsState;
  /** The scheduled tasks, as far as they are known here. */
  tasks?: readonly ScheduleView[];
  onToast: (msg: string) => void;
  /** Less is allowed now, which may keep a task from running. */
  onLowered?: () => void;
  /** Somebody wanted to say yes on this device and has to set it up first. */
  isForYes?: boolean;
}

/** The tab "Connections" of the library: what is connected, what it may do, and how this device says yes. */
export function ConnectionsPane({ connections, tasks = [], onToast, onLowered, isForYes = false }: ConnectionsPaneProps) {
  const { overview, failed, refresh, lower, setUp } = connections;
  const [open, setOpen] = useState<string | null>(null);
  /** Without it nothing can be switched on, so it comes first, and stays there to say that it worked. */
  const beginsWithYes = useRef(false);

  if (!overview) {
    return (
      <div className="settings-row" role="status">
        <span className="option-card-desc">{failed ? 'Could not get this from your Mac.' : 'Loading…'}</span>
        {failed && (
          <button type="button" className="pill-btn" onClick={() => void refresh()}>
            Try again
          </button>
        )}
      </div>
    );
  }

  const isEmpty = overview.connections.length === 0;
  beginsWithYes.current ||= (!isEmpty || isForYes) && !overview.yesKey;
  const sayingYes = <SayingYes yesKey={overview.yesKey} isEmpty={isEmpty} isForYes={isForYes} onSetUp={setUp} />;
  return (
    <div className="connections-pane">
      {beginsWithYes.current && sayingYes}
      {isEmpty ? (
        <Beginning />
      ) : (
        <>
          <p className="settings-intro">
            Services that your agents may use, such as Notion. You connect them on your Mac, with <code>{CONNECT_COMMAND}</code>.
          </p>
          <ul className="connection-list">
            {overview.connections.map((one) => (
              <Connection
                key={one.id}
                connection={one}
                tasksPause={sayTasksPause(tasks, one.id)}
                isOpen={open === one.id}
                onToggle={() => setOpen(open === one.id ? null : one.id)}
                onLower={(change) => void lower(one.id, change).then((problem) => (problem ? onToast(problem) : onLowered?.()))}
              />
            ))}
          </ul>
        </>
      )}
      {!beginsWithYes.current && sayingYes}
      {!isEmpty && <AddSkill />}
    </div>
  );
}

function Beginning() {
  return (
    <section className="connections-begin" aria-label="Nothing is connected">
      <PlugIcon size={28} />
      <p>
        Connections let your agents use services such as Notion or Linear, to look things up there and, after your yes, to
        change something. Nothing is connected yet.
      </p>
      <p className="option-card-desc">To start, open Terminal on your Mac in the folder of AI-Collab and type:</p>
      <CommandLine command={CONNECT_COMMAND} />
    </section>
  );
}

interface ConnectionProps {
  connection: ConnectionView;
  /** What becomes of the scheduled tasks when it is switched off. Empty: nothing. */
  tasksPause: string;
  isOpen: boolean;
  onToggle: () => void;
  onLower: (change: LowerBody) => void;
}

function Connection({ connection, tasksPause, isOpen, onToggle, onLower }: ConnectionProps) {
  const id = useId();
  const [switchingOff, setSwitchingOff] = useState(false);
  const { name, agents, tools, isOn } = connection;
  const news = isUsable(connection) ? describeNews(connection) : null;
  const line = isUsable(connection)
    ? [describeState(connection), describeTools(connection), agents.length > 0 ? nameAgents(agents) : 'No agent may use it']
    : [describeState(connection)];
  return (
    <li className="connection-item">
      <button type="button" className="connection-head" aria-expanded={isOpen} aria-controls={`${id}-more`} onClick={onToggle}>
        <PlugIcon size={20} />
        <span className="connection-head-text">
          <span className="option-card-title">{name}</span>
          <span className={isUsable(connection) ? 'option-card-desc' : 'option-card-desc connection-missing'}>{line.join(' · ')}</span>
          {news && <span className="option-card-desc connection-missing">{news}</span>}
        </span>
        <ChevronIcon size={18} className={isOpen ? 'connection-chevron is-open' : 'connection-chevron'} />
      </button>
      {isOpen && (
        <div id={`${id}-more`} className="connection-more">
          <h4 className="field-label">Agents that may use it</h4>
          {agents.length === 0 && <p className="option-card-desc">None.</p>}
          <ul className="plain-list">
            {agents.map((agent) => (
              <li key={agent} className="connection-row">
                <AiDoor agent={agent}>
                  <AgentMark agentId={agent} size={24} />
                  <span className="option-card-title">{agentName(agent)}</span>
                </AiDoor>
                <ConfirmButton
                  className="btn-ghost"
                  label="Take away"
                  confirmLabel={`Tap again: no ${name} for ${agentName(agent)}`}
                  onConfirm={() => onLower({ withoutAgents: [agent] })}
                />
              </li>
            ))}
          </ul>
          <Tools tools={tools} onLower={onLower} />
          {isOn &&
            (switchingOff ? (
              <SecondTap
                question={`Switch ${name} off?`}
                yes="Switch it off"
                danger
                onNo={() => setSwitchingOff(false)}
                onYes={() => {
                  setSwitchingOff(false);
                  onLower({ isOn: false });
                }}
              >
                Agents stop using {name} now, in every conversation. {tasksPause && `${tasksPause} `}To switch it on again, use your Mac.
              </SecondTap>
            ) : (
              <button type="button" className="btn-secondary" onClick={() => setSwitchingOff(true)}>
                Switch off
              </button>
            ))}
          <p className="option-card-desc">Here you can only allow less. To allow more, use your Mac.</p>
        </div>
      )}
    </li>
  );
}

const RULE_WORDS: Record<ToolRule, string> = { free: 'Runs without asking', ask: 'Asks first', off: 'Off' };
/** From the most to the least. */
const RULES: ToolRule[] = ['free', 'ask', 'off'];

function Tools({ tools, onLower }: { tools: ToolView[]; onLower: (change: LowerBody) => void }) {
  const on = tools.filter(isToolOn);
  const off = tools.filter((tool) => !isToolOn(tool));
  return (
    <>
      <h4 className="field-label">What it can do</h4>
      {on.length === 0 && <p className="option-card-desc">Everything is off.</p>}
      <ul className="plain-list">
        {on.map((tool) => (
          <Tool key={tool.name} tool={tool} onLower={onLower} />
        ))}
      </ul>
      {off.length > 0 && (
        <details className="fold">
          <summary>
            {off.length === 1 ? '1 tool is off' : `${off.length} tools are off`}
            <ChevronIcon size={14} className="chevron" />
          </summary>
          <ul className="plain-list">
            {off.map(({ name, title, news, unusable }) => (
              <li key={name} className="connection-tool">
                <span className="option-card-title">{title}</span>
                <span className="option-card-desc">{unusable ?? (news ? NEWS_WORDS[news] : 'Off')}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

const NEWS_WORDS: Record<NonNullable<ToolView['news']>, string> = {
  new: 'New. Look at it on your Mac.',
  changed: 'It has changed. Look at it on your Mac.',
  gone: 'It is not offered any more.',
};

function Tool({ tool, onLower }: { tool: ToolView; onLower: (change: LowerBody) => void }) {
  const id = useId();
  return (
    <li className="connection-tool">
      <span className="option-card-title" id={id}>
        {tool.title}
      </span>
      <span className="option-card-desc">
        {tool.looks ? 'Only looks things up. ' : 'Changes something. '}
        {tool.description}
      </span>
      <select
        className="field-input"
        aria-labelledby={id}
        value={tool.rule}
        onChange={(e) => onLower({ tools: { [tool.name]: e.target.value as 'off' | 'ask' } })}
      >
        {RULES.slice(RULES.indexOf(tool.rule)).map((rule) => (
          <option key={rule} value={rule}>
            {RULE_WORDS[rule]}
          </option>
        ))}
      </select>
    </li>
  );
}

interface SayingYesProps {
  yesKey: ConnectionsOverview['yesKey'];
  isEmpty: boolean;
  isForYes: boolean;
  onSetUp: ConnectionsState['setUp'];
}

/** The number comes from the Mac, so that a device that only got hold of a sign-in cannot say yes. */
function SayingYes({ yesKey, isEmpty, isForYes, onSetUp }: SayingYesProps) {
  const id = useId();
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    // Whoever comes for this does not have to look for it. The sheet around it opens only after this.
    if (isForYes) window.setTimeout(() => titleRef.current?.focus(), 0);
  }, [isForYes]);
  const face = faceWords();
  const form = <SetUpYes onSetUp={onSetUp} />;

  const later = (words: string) => (
    // Closed again once it worked.
    <details key={yesKey?.credentialId} className="fold saying-yes-later">
      <summary>
        {words}
        <ChevronIcon size={14} className="chevron" />
      </summary>
      <div className="fold-body">{form}</div>
    </details>
  );

  if (yesKey) {
    return (
      <section className="settings-card" aria-labelledby={`${id}-title`}>
        <h3 id={`${id}-title`} className="card-heading">
          Saying yes on this device
        </h3>
        <p className="saying-yes-done" role="status">
          <CheckIcon size={16} />
          This device can say yes with {face}.
        </p>
        {isForYes && <p className="option-card-desc">Close this and say yes where you were.</p>}
        {/* The device can lose its half of the key, and then it says nothing but that it did not work. */}
        {later('It does not work any more')}
      </section>
    );
  }
  if (isEmpty && !isForYes) return later('I have a number from my Mac');
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <h3 ref={titleRef} id={`${id}-title`} className="card-heading" tabIndex={-1}>
        Saying yes on this device
      </h3>
      <p className="option-card-desc">
        {isForYes
          ? `Not set up. You need ${face} to say yes here.`
          : `Not set up. You need ${face} to switch a connection on, and to say yes before an agent changes something. Without it you can still say no here.`}
      </p>
      {form}
    </section>
  );
}
