import { useEffect, useRef, useState } from 'react';
import type { AccessEntry, AccessLimitPatch, AccessOverview, AgentAccess } from '../../../shared/access.js';
import type { ConnectionView } from '../../../shared/connections.js';
import type { LinkedView } from '../../../shared/linked.js';
import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { BLOCK_REASONS } from '../../lib/access.js';
import { toolWords } from '../../lib/ais.js';
import { CONNECT_COMMAND, describeState, describeUnable } from '../../lib/connections.js';
import { isUsable, type ConnectionsState } from '../../lib/use-connections.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { NEVER_COMMANDS } from '../AccessSheet.js';
import { SwitchRow } from '../Choices.js';
import { AiWorkspace } from '../machines/AiWorkspace.js';
import { SecondTap } from '../SecondTap.js';
import { AccessNotThere } from './ProjectFolders.js';

const SWITCHES: ReadonlyArray<{ key: keyof AgentAccess; title: string }> = [
  { key: 'web', title: 'Web search' },
  { key: 'files', title: 'Project files' },
  { key: 'changes', title: 'Suggest file changes' },
];

/** An agent that cannot open files gets their text from the app, which is still the owner's to allow. */
const asText = ({ supported }: AccessEntry) => !supported.files && supported.changes;

const canSwitch = (entry: AccessEntry, key: keyof AgentAccess): boolean =>
  entry.supported[key] || (key === 'files' && asText(entry));

function hintFor(entry: AccessEntry, key: keyof AgentAccess, linked: LinkedView | undefined): string | undefined {
  if (!canSwitch(entry, key)) {
    return !isBuiltIn(entry.provider) && key === 'web' ? 'Cannot search the web.' : BLOCK_REASONS.connection;
  }
  if (key === 'files' && linked?.place === 'company') {
    return `It cannot open the folder. Where changes are on, the app sends the texts of files to ${linked.placeName}.`;
  }
  if (key === 'files' && asText(entry)) {
    return 'It cannot open the folder. Where changes are on, the app sends it files as text.';
  }
  if (key === 'changes') {
    return entry.limit.files ? 'In a copy. You see every change and decide.' : 'Works only with “Project files” on.';
  }
  return undefined;
}

interface AiUseProps {
  agent: ProviderId;
  linked: LinkedView | undefined;
  access: AccessOverview | null;
  accessFailed: boolean;
  services: ConnectionsState | null;
  health: ProviderHealth | undefined;
  onChangeLimit: (id: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onReloadAccess: () => void;
  onOpenConnections: () => void;
  /** Something was taken away, and scheduled tasks may go by it. */
  onLowered: () => void;
  onToast: Toast;
}

/** What it may use at most. One row for each kind of thing, so that another kind is one more row at the end. */
export function AiUse(props: AiUseProps) {
  const { agent, linked, access, accessFailed, services, onChangeLimit, onReloadAccess } = props;
  const [saving, setSaving] = useState(false);
  const entry = access?.agents.find(({ provider }) => provider === agent);
  // An AI that is not there any more has nothing to limit.
  if (access && !entry) return null;
  const bothOn = entry !== undefined && (['web', 'files'] as const).every((key) => entry.limit[key] && canSwitch(entry, key));

  return (
    <section className="settings-card ai-use" aria-label="What it may use">
      <h3 className="card-heading">What it may use</h3>
      <p className="option-card-desc">
        At most, in any conversation. Every conversation starts with chat only, and you switch things on there.
      </p>
      {!entry ? (
        <AccessNotThere failed={accessFailed} onRetry={onReloadAccess} />
      ) : (
        SWITCHES.map(({ key, title }) => (
          <SwitchRow
            key={key}
            title={title}
            context={agentName(agent)}
            hint={hintFor(entry, key, linked)}
            checked={entry.limit[key] && canSwitch(entry, key)}
            disabled={!canSwitch(entry, key) || saving}
            onChange={(on) => {
              setSaving(true);
              void onChangeLimit(agent, { [key]: on }).finally(() => setSaving(false));
            }}
          />
        ))
      )}
      {services && <AiConnections {...props} services={services} />}
      <AiWorkspace agent={agent} health={props.health} onToast={props.onToast} />
      <p className="option-card-desc ai-use-foot">{NEVER_COMMANDS}</p>
      {bothOn && (
        <p className="notice-box">
          When a conversation has web search and files both on, text from files could end up in searches.
        </p>
      )}
    </section>
  );
}

function AiConnections({
  agent,
  services,
  onOpenConnections,
  onLowered,
  onToast,
}: Pick<AiUseProps, 'agent' | 'onOpenConnections' | 'onLowered' | 'onToast'> & { services: ConnectionsState }) {
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const { overview } = services;
  const mine = isBuiltIn(agent) ? (overview?.connections.filter((one) => one.agents.includes(agent)) ?? []) : [];
  const unable = overview ? describeUnable([agent], overview) : [];

  const takeAway = async (one: ConnectionView) => {
    const problem = await services.lower(one.id, { withoutAgents: [agent] });
    onToast(problem ?? `${agentName(agent)} cannot use ${one.name} any more.`);
    if (problem) return;
    onLowered();
    // Its row is gone, and with it the button that had the focus.
    titleRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="ai-use-row">
      <h4 ref={titleRef} className="option-card-title" tabIndex={-1}>
        Connections
      </h4>
      {!isBuiltIn(agent) ? (
        <span className="option-card-desc">It cannot use connections.</span>
      ) : !overview ? (
        services.failed ? (
          <div className="settings-row" role="status">
            <span className="option-card-desc">Could not load your connections.</span>
            <button type="button" className="pill-btn" onClick={() => void services.refresh()}>
              Try again
            </button>
          </div>
        ) : (
          <span className="option-card-desc">Loading…</span>
        )
      ) : (
        <>
          {unable.length > 0 ? (
            <span className="option-card-desc">{unable.join(' ')}</span>
          ) : mine.length > 0 ? (
            <ul className="plain-list">
              {mine.map((one) => (
                <li key={one.id}>
                  <Allowed agent={agent} connection={one} onTakeAway={() => void takeAway(one)} />
                </li>
              ))}
            </ul>
          ) : null}
          <span className="option-card-desc">
            {overview.connections.length === 0
              ? 'None. You connect services on your Mac: '
              : `${mine.length === 0 && unable.length === 0 ? 'None. ' : ''}Here you can only allow less. To allow more, use your Mac: `}
            <code>{CONNECT_COMMAND}</code>
          </span>
          {overview.connections.length > 0 && (
            <div>
              <button type="button" className="btn-secondary" onClick={onOpenConnections}>
                What each one can do
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Allowed({ agent, connection, onTakeAway }: { agent: ProviderId; connection: ConnectionView; onTakeAway: () => void }) {
  const [asking, setAsking] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking) buttonRef.current?.focus({ preventScroll: true });
    wasAsking.current = asking;
  }, [asking]);
  const { name } = connection;

  if (asking) {
    return (
      <SecondTap
        question={`Take ${name} away from ${agentName(agent)}?`}
        yes="Take away"
        danger
        onYes={() => {
          setAsking(false);
          onTakeAway();
        }}
        onNo={() => setAsking(false)}
      >
        Only your Mac can give it back.
      </SecondTap>
    );
  }
  return (
    <div className="settings-row ai-connection">
      <span className="row-text">
        <span className="option-card-title">{name}</span>
        <span className="option-card-desc">{isUsable(connection) ? toolWords(connection) : describeState(connection)}</span>
      </span>
      <button ref={buttonRef} type="button" className="pill-btn" aria-label={`Take away: ${name}`} onClick={() => setAsking(true)}>
        Take away
      </button>
    </div>
  );
}
