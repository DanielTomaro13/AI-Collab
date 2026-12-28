import { useState } from 'react';
import type { AccessLimitPatch, AccessOverview, AgentAccess } from '../../shared/access.js';
import type { ProviderId } from '../../shared/types.js';
import { BLOCK_REASONS } from '../lib/access.js';
import { AGENT_META } from '../lib/format.js';
import { ADD_FOLDER_COMMAND } from './AccessSheet.js';
import { AgentMark } from './AgentMark.js';
import { SwitchRow } from './Choices.js';
import { FolderIcon } from './Icons.js';

interface AccessSettingsProps {
  overview: AccessOverview | null;
  loadFailed: boolean;
  /** Agents that are set up. The others have nothing to limit. */
  agents: ProviderId[];
  onChangeLimit: (provider: ProviderId, patch: AccessLimitPatch) => Promise<void>;
  onRetry: () => void;
}

const SWITCHES: ReadonlyArray<{ key: keyof AgentAccess; title: string }> = [
  { key: 'web', title: 'Web search' },
  { key: 'files', title: 'Project files' },
];

/** The owner's limits: what each agent may use at most, in any conversation. */
export function AccessSettings({
  overview,
  loadFailed,
  agents,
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
        you switch things on there. Agents can never run commands or change files.
      </p>

      {overview.agents
        .filter((entry) => agents.includes(entry.provider))
        .map(({ provider, limit, supported }) => (
          <section
            key={provider}
            className="settings-card"
            aria-label={`${AGENT_META[provider].name} access`}
          >
            <h3 className="card-heading">
              <AgentMark agentId={provider} />
              {AGENT_META[provider].name}
            </h3>
            {SWITCHES.map(({ key, title }) => (
              <SwitchRow
                key={key}
                title={title}
                context={AGENT_META[provider].name}
                hint={supported[key] ? undefined : BLOCK_REASONS.connection}
                checked={limit[key] && supported[key]}
                disabled={!supported[key] || saving === provider}
                onChange={(on) => change(provider, { [key]: on })}
              />
            ))}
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
                {!project.available && (
                  <span className="option-card-desc">Not found on the Mac any more</span>
                )}
              </li>
            ))}
          </ul>
        )}
        <span className="option-card-desc">
          Folders are added on the Mac with <code>{ADD_FOLDER_COMMAND}</code>.
        </span>
      </section>
    </>
  );
}
