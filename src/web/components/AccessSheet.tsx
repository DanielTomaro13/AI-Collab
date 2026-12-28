import type { AccessOverview } from '../../shared/access.js';
import type { ProviderId } from '../../shared/types.js';
import {
  BLOCK_REASONS,
  describeAgentAccess,
  findProject,
  type AccessBlock,
  type ConversationChoices,
} from '../lib/access.js';
import { AGENT_META } from '../lib/format.js';
import { useSheet } from '../lib/hooks.js';
import { AgentMark } from './AgentMark.js';
import { SwitchRow } from './Choices.js';
import { BlockedIcon, CheckIcon, CloseIcon, FolderIcon, GlobeIcon } from './Icons.js';

export const ADD_FOLDER_COMMAND = 'npm run projects -- add <folder>';

interface AccessSheetProps {
  open: boolean;
  choices: ConversationChoices;
  overview: AccessOverview | null;
  loadFailed: boolean;
  /** The agents that may answer the next message. */
  agents: ProviderId[];
  autoPicks: boolean;
  answering: boolean;
  onChange: (patch: Partial<ConversationChoices>) => void;
  onOpenSettings: () => void;
  onRetry: () => void;
  onClose: () => void;
}

export function AccessSheet({
  open,
  choices,
  overview,
  loadFailed,
  agents,
  autoPicks,
  answering,
  onChange,
  onOpenSettings,
  onRetry,
  onClose,
}: AccessSheetProps) {
  const dialogRef = useSheet(open);
  const chosenProject = findProject(overview, choices.workspaceId);
  const projects = [...(overview?.projects ?? [])];
  // A folder that was taken off the list on the Mac stays visible, so it can be switched off here.
  if (chosenProject && !projects.some((p) => p.id === chosenProject.id)) projects.push(chosenProject);
  const states = overview ? describeAgentAccess(overview, agents, choices) : [];
  const nothingOn = !choices.webAccess && !chosenProject;

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="access-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="access-sheet-title" className="sheet-title">
          What agents can use here
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <SwitchRow
          title="Web search"
          hint="Agents can look things up on the web."
          icon={<GlobeIcon size={20} />}
          checked={choices.webAccess}
          onChange={(webAccess) => onChange({ webAccess })}
        />

        <fieldset className="choice-list">
          <legend className="field-label">Project folder</legend>
          <span className="option-card-desc">
            Agents can read and search the files in the folder you choose.
          </span>
          <label className="choice-row">
            <input
              type="radio"
              name="project-folder"
              checked={!chosenProject}
              onChange={() => onChange({ workspaceId: null })}
            />
            <span className="option-card-title">None</span>
          </label>
          {projects.map((project) => (
            <label key={project.id} className="choice-row">
              <input
                type="radio"
                name="project-folder"
                checked={project.id === choices.workspaceId}
                disabled={!project.available}
                onChange={() => onChange({ workspaceId: project.id })}
              />
              <FolderIcon size={18} />
              <span className="choice-row-text">
                <span className="option-card-title">{project.name}</span>
                {!project.available && (
                  <span className="option-card-desc">Not found on the Mac any more.</span>
                )}
              </span>
            </label>
          ))}
          {overview && projects.length === 0 && (
            <p className="option-card-desc">
              No folders yet. Add one on the Mac: <code>{ADD_FOLDER_COMMAND}</code>
            </p>
          )}
        </fieldset>

        {choices.webAccess && chosenProject && (
          <p className="notice-box">
            With web search and files both on, text from files could end up in searches.
          </p>
        )}

        <section className="settings-card" aria-label="What each agent gets">
          <h3 className="card-heading">What each agent gets</h3>
          {autoPicks && !nothingOn && (
            <span className="option-card-desc">Auto picks from these agents.</span>
          )}
          {loadFailed && !overview ? (
            <div className="settings-row">
              <span className="option-card-desc">Could not load the settings of the agents.</span>
              <button type="button" className="pill-btn" onClick={onRetry}>
                Try again
              </button>
            </div>
          ) : nothingOn ? (
            <span className="option-card-desc">Nothing is on, so agents only chat.</span>
          ) : (
            <ul className="access-agent-list">
              {states.map((state) => (
                <li key={state.agentId}>
                  <AgentMark agentId={state.agentId} />
                  <span className="agent-name-tag">{AGENT_META[state.agentId].name}</span>
                  <span className="access-agent-states">
                    <AccessState label="Web search" block={state.web} />
                    <AccessState label="Files" block={state.files} />
                  </span>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn-secondary" onClick={onOpenSettings}>
            Change limits in Settings
          </button>
        </section>

        <p className="option-card-desc">
          Agents can never run commands or change files.
          {answering && ' The answer being written now keeps what it started with.'}
        </p>
      </div>

      <div className="sheet-footer sheet-footer-split">
        <span className="option-card-desc">Changes count from your next message.</span>
        <button type="button" className="btn-primary" onClick={onClose}>
          Done
        </button>
      </div>
    </dialog>
  );
}

function AccessState({ label, block }: { label: string; block: AccessBlock }) {
  if (block === 'not_chosen') return null;
  return (
    <span className={block ? 'access-state blocked' : 'access-state allowed'}>
      {block ? <BlockedIcon size={14} /> : <CheckIcon size={14} />}
      <span>
        {label}: {block ? BLOCK_REASONS[block] : 'yes'}
      </span>
    </span>
  );
}
