import { useId, useState } from 'react';
import type { ConnectionsOverview, ConnectionView, LowerBody, ToolRule, ToolView } from '../../../shared/connections.js';
import { nameAgents } from '../../../shared/wording.js';
import { AGENT_META } from '../../lib/format.js';
import { CONNECT_COMMAND, describeNews, describeState, describeTools, isToolOn } from '../../lib/connections.js';
import { isUsable, type ConnectionsState } from '../../lib/use-connections.js';
import { faceWords, whyNoYes } from '../../lib/yes.js';
import { AgentMark } from '../AgentMark.js';
import { ConfirmButton } from '../ConfirmButton.js';
import { CheckIcon, ChevronIcon, PlugIcon } from '../Icons.js';
import { SecondTap } from '../SecondTap.js';
import { AddSkill } from './AddSkill.js';
import { CommandLine } from './CommandLine.js';

interface ConnectionsPaneProps {
  connections: ConnectionsState;
  onToast: (msg: string) => void;
}

/** The tab "Connections" of the library: what is connected, what it may do, and how this device says yes. */
export function ConnectionsPane({ connections, onToast }: ConnectionsPaneProps) {
  const { overview, failed, refresh, lower, setUp } = connections;
  const [open, setOpen] = useState<string | null>(null);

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
  return (
    <div className="connections-pane">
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
                isOpen={open === one.id}
                onToggle={() => setOpen(open === one.id ? null : one.id)}
                onLower={(change) => void lower(one.id, change).then((problem) => problem && onToast(problem))}
              />
            ))}
          </ul>
        </>
      )}
      <SayingYes yesKey={overview.yesKey} isEmpty={isEmpty} onSetUp={setUp} />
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
  isOpen: boolean;
  onToggle: () => void;
  onLower: (change: LowerBody) => void;
}

function Connection({ connection, isOpen, onToggle, onLower }: ConnectionProps) {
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
                <AgentMark agentId={agent} size={24} />
                <span className="option-card-title">{AGENT_META[agent].name}</span>
                <ConfirmButton
                  className="btn-ghost"
                  label="Take away"
                  confirmLabel={`Tap again: no ${name} for ${AGENT_META[agent].name}`}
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
                Agents stop using {name} now, in every conversation. To switch it on again, use your Mac.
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

const DIGITS = 6;

interface SayingYesProps {
  yesKey: ConnectionsOverview['yesKey'];
  isEmpty: boolean;
  onSetUp: ConnectionsState['setUp'];
}

/** The number comes from the Mac, so that a device that only got hold of a sign-in cannot say yes. */
function SayingYes({ yesKey, isEmpty, onSetUp }: SayingYesProps) {
  const id = useId();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const face = faceWords();
  const cannot = whyNoYes();

  const form = cannot ? (
    <p className="option-card-desc">{cannot}</p>
  ) : (
    <form
      className="saying-yes"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setProblem(null);
        void onSetUp(code.replaceAll(/\D/g, ''))
          .then((why) => {
            setProblem(why);
            if (!why) setCode('');
          })
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={`${id}-code`} className="option-card-desc">
        Get a number on your Mac with <code>{CONNECT_COMMAND}</code>, then enter it here.
      </label>
      <div className="saying-yes-row">
        <input
          id={`${id}-code`}
          className="field-input"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="000 000"
          maxLength={DIGITS + 3}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <button type="submit" className="btn-primary" disabled={busy || code.replaceAll(/\D/g, '').length !== DIGITS}>
          {busy ? 'Setting up…' : /^\S+ ID$/.test(face) ? `Set up ${face}` : 'Set up'}
        </button>
      </div>
      {problem && (
        <p className="question-problem" role="alert">
          {problem}
        </p>
      )}
    </form>
  );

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
        {/* The device can lose its half of the key, and then it says nothing but that it did not work. */}
        {later('It does not work any more')}
      </section>
    );
  }
  if (isEmpty) return later('I have a number from my Mac');
  return (
    <section className="settings-card" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="card-heading">
        Saying yes on this device
      </h3>
      <p className="option-card-desc">
        Not set up. Before an agent changes something in a service, you say yes with {face}. Without it you can still say no here.
      </p>
      {form}
    </section>
  );
}
