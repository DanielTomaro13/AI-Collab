import { useState } from 'react';
import type { AccessLimitPatch, AccessOverview, AgentAccess } from '../../shared/access.js';
import type { ConnectionsOverview } from '../../shared/connections.js';
import type { LinkedView } from '../../shared/linked.js';
import { isBuiltIn, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { BLOCK_REASONS } from '../lib/access.js';
import { namesFor } from '../lib/connections.js';
import { ADD_FOLDER_COMMAND, NEVER_COMMANDS } from './AccessSheet.js';
import { AgentMark } from './AgentMark.js';
import { SwitchRow } from './Choices.js';
import { ChevronIcon, FolderIcon } from './Icons.js';

interface AccessSettingsProps {
  overview: AccessOverview | null;
  loadFailed: boolean;
  /** Agents that are set up. The others have nothing to limit. */
  agents: ProviderId[];
  providers?: ProviderHealth[];
  /** Absent while nothing is connected. */
  connections?: ConnectionsOverview | null;
  onOpenConnections?: () => void;
  onChangeLimit: (provider: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onRetry: () => void;
}

const SWITCHES: ReadonlyArray<{ key: keyof AgentAccess; title: string }> = [
  { key: 'web', title: 'Web search' },
  { key: 'files', title: 'Project files' },
  { key: 'changes', title: 'Suggest file changes' },
];

type AgentEntry = AccessOverview['agents'][number];

/** An agent that cannot open files gets their text from the app, which is still the owner's to allow. */
const asText = ({ supported }: AgentEntry) => !supported.files && supported.changes;

function canSwitch(entry: AgentEntry, key: keyof AgentAccess): boolean {
  return entry.supported[key] || (key === 'files' && asText(entry));
}

function hintFor(entry: AgentEntry, key: keyof AgentAccess, linked: LinkedView | undefined): string | undefined {
  const isLinked = !isBuiltIn(entry.provider);
  if (!canSwitch(entry, key)) return isLinked && key === 'web' ? 'Cannot search the web.' : BLOCK_REASONS.connection;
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

/** The owner's limits: what each agent may use at most, in any conversation. */
export function AccessSettings({
  overview,
  loadFailed,
  agents,
  providers = [],
  connections,
  onOpenConnections,
  onChangeLimit,
  onRetry,
}: AccessSettingsProps) {
  const [saving, setSaving] = useState<ProviderId | null>(null);

  if (!overview) {
    return (
      <div className="settings-card">
        <div className="settings-row">
          <span className="option-card-desc">
            {loadFailed ? 'Could not load the access settings.' : 'Loading…'}
          </span>
          {loadFailed && (
            <button type="button" className="pill-btn" onClick={onRetry}>
              Try again
            </button>
          )}
        </div>
      </div>
    );
  }

  const change = (provider: ProviderId, patch: AccessLimitPatch) => {
    setSaving(provider);
    void onChangeLimit(provider, patch).finally(() => setSaving(null));
  };

  return (
    <>
      <p className="settings-intro">
        Choose what each agent may use at most. Every new conversation starts with chat only, and
        you switch things on there. {NEVER_COMMANDS}
      </p>

      {overview.agents
        .filter((entry) => agents.includes(entry.provider))
        .map((entry) => ({
          entry,
          provider: entry.provider,
          limit: entry.limit,
          linked: providers.find((health) => health.provider === entry.provider)?.linked,
        }))
        .map(({ entry, provider, limit, linked }) => (
          <section
            key={provider}
            className="settings-card"
            aria-label={`${agentName(provider)} access`}
          >
            <h3 className="card-heading">
              <AgentMark agentId={provider} />
              <bdi>{agentName(provider)}</bdi>
            </h3>
            {SWITCHES.map(({ key, title }) => (
              <SwitchRow
                key={key}
                title={title}
                context={agentName(provider)}
                hint={hintFor(entry, key, linked)}
                checked={limit[key] && canSwitch(entry, key)}
                disabled={!canSwitch(entry, key) || saving === provider}
                onChange={(on) => change(provider, { [key]: on })}
              />
            ))}
            {connections && connections.connections.length > 0 && isBuiltIn(provider) && (
              <button type="button" className="switch-row connections-line" onClick={onOpenConnections}>
                <span className="switch-row-text">
                  <span className="option-card-title">Connections</span>
                  <span className="option-card-desc">{namesFor(provider, connections).join(', ') || 'None'}</span>
                </span>
                <ChevronIcon size={18} className="connections-line-go" />
              </button>
            )}
          </section>
        ))}

      <p className="notice-box">
        When a conversation has web search and files both on, text from files could end up in
        searches.
      </p>

      <section className="settings-card" aria-label="Project folders">
        <h3 className="card-heading">Project folders</h3>
        {overview.projects.length === 0 ? (
          <span className="option-card-desc">No folders yet.</span>
        ) : (
          <ul className="plain-list">
            {overview.projects.map((project) => (
              <li key={project.id} className="folder-row">
                <FolderIcon size={18} />
                <span className="option-card-title">{project.name}</span>
                <span className="option-card-desc">
                  {!project.available
                    ? 'Not found on the Mac any more'
                    : project.changes
                      ? 'Changes can be suggested'
                      : 'Agents can only read it'}
                </span>
              </li>
            ))}
          </ul>
        )}
        <span className="option-card-desc">
          Folders are added on the Mac with <code>{ADD_FOLDER_COMMAND}</code>. To allow changes in one,
          use <code>npm run projects -- changes &lt;name&gt; on</code> there.
        </span>
      </section>
    </>
  );
}
