import { Fragment, type ReactNode } from 'react';
import { allowChangesCommand, type AccessOverview } from '../../shared/access.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { agentName, joinNames } from '../../shared/wording.js';
import {
  BLOCK_REASONS,
  describeAgentAccess,
  findProject,
  type AccessBlock,
  type ConversationChoices,
} from '../lib/access.js';
import { blockOf } from '../lib/connections.js';
import { useSheet } from '../lib/hooks.js';
import { sayFilesAsText } from '../lib/linked.js';
import { workspaceBlock } from '../lib/machines.js';
import { ADD_FOLDER_COMMAND, mayWorkThere } from '../lib/projects.js';
import type { ConnectionsState } from '../lib/use-connections.js';
import { AgentMark } from './AgentMark.js';
import { AiDoor } from './ais/AiDoor.js';
import { SwitchRow } from './Choices.js';
import { ProjectChoice } from './machines/ProjectChoice.js';
import { NotTogether, WorkspaceRow, type WorkspaceChoice } from './machines/WorkspaceRow.js';
import { BlockedIcon, CheckIcon, CloseIcon, EditIcon, FolderIcon, GlobeIcon } from './Icons.js';

export { ADD_FOLDER_COMMAND };
export const NEVER_COMMANDS =
  'Agents never run commands on your Mac. Only the app writes to your folder, and only after your yes.';

interface AccessSheetProps {
  open: boolean;
  choices: ConversationChoices;
  overview: AccessOverview | null;
  loadFailed: boolean;
  /** The agents that may answer the next message. */
  agents: ProviderId[];
  autoPicks: boolean;
  /** One agent or the team answers next. With several answers side by side nobody changes files. */
  canWrite: boolean;
  providers?: ProviderHealth[];
  /** ChatGPT is set up, which cannot open files itself. */
  hasChatGpt: boolean;
  answering: boolean;
  /** The switches for connected services. */
  connections?: ReactNode;
  /** What of them is on here. */
  services?: ConnectionsState | null;
  /** The computer of their own. Absent: nothing about it is shown. */
  workspace?: WorkspaceChoice;
  onChange: (patch: Partial<ConversationChoices>) => void;
  /** Opens "Your AIs", where the owner says what each may use at most. */
  onOpenAis: () => void;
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
  canWrite,
  providers = [],
  hasChatGpt,
  answering,
  connections,
  services,
  workspace,
  onChange,
  onOpenAis,
  onRetry,
  onClose,
}: AccessSheetProps) {
  const dialogRef = useSheet(open);
  const chosenProject = findProject(overview, choices.workspaceId);
  const projects = [...(overview?.projects ?? [])];
  // A folder that was taken off the list on the Mac stays visible, so it can be switched off here.
  if (chosenProject && !projects.some((p) => p.id === chosenProject.id)) projects.push(chosenProject);
  const states = overview ? describeAgentAccess(overview, agents, choices) : [];
  const servicesOn = services?.on ?? [];
  const isInIt = workspace?.isOn === true;
  /** A workspace never goes together with what can be read of the owner. */
  const isApart = workspace !== undefined && (isInIt || workspace.wasUsed);
  const projectInIt = isInIt ? workspace.project.here : null;
  /** They may use the workspace, but not read files, so one with a project in it stays closed for them. */
  const keptOut = (id: ProviderId): boolean =>
    projectInIt !== null && workspaceBlock(id, workspace!.overview!, providers) === null && !mayWorkThere(id, projectInIt, overview);
  /** The switch of the conversation is on, and does nothing as long as all of them are off. */
  const areAllOff = workspace?.overview?.setup?.isOn === false;
  /** What an AI in the workspace gets of the project in it. */
  const inIt =
    overview && workspace?.overview && !areAllOff && projectInIt && projectInIt.state !== 'out'
      ? describeAgentAccess(overview, agents.filter((id) => workspaceBlock(id, workspace.overview!, providers) === null), {
          ...choices, workspaceId: projectInIt.project, changeFiles: projectInIt.suggests,
        })
      : [];
  const nothingOn = !choices.webAccess && !chosenProject && servicesOn.length === 0 && !isInIt;
  /** Everything that text could travel between. */
  const sources = [...(choices.webAccess ? ['web search'] : []), ...(chosenProject ? ['files'] : []), ...servicesOn.map(({ name }) => name)];
  const chatGpt = overview?.agents.find((a) => a.provider === 'codex');
  const sendsText =
    hasChatGpt && chatGpt !== undefined && !chatGpt.supported.files && chatGpt.supported.changes && chatGpt.limit.files;
  const getsText = agents.filter((id) =>
    overview?.agents.some(({ provider, limit }) => provider === id && limit.files && limit.changes),
  );
  // A yes for one folder is no yes for another one.
  const chooseFolder = (workspaceId: string | null) =>
    onChange({ workspaceId, ...(choices.changeFiles ? { changeFiles: false } : {}) });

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

        {workspace && <WorkspaceRow choice={workspace} />}
        {isInIt && (
          <ProjectChoice
            project={workspace.project}
            access={overview}
            without={autoPicks || !workspace.isAsked || !workspace.overview ? [] : agents.filter(keptOut)}
            isAnswering={workspace.isAnswering}
            online={workspace.online}
            isShown={open}
            onSetUpYes={workspace.onSetUpYes}
            onToast={workspace.onToast}
          />
        )}
        {isApart && <NotTogether choice={workspace} hasConnections={(services?.overview?.connections.length ?? 0) > 0} />}

        {!isApart && (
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
                onChange={() => chooseFolder(null)}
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
                  onChange={() => chooseFolder(project.id)}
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
        )}

        {!isApart && chosenProject?.available && (
          <div className="change-files-choice">
            <SwitchRow
              title="Suggest file changes"
              hint={
                chosenProject.changes ? (
                  `Agents work on a copy of “${chosenProject.name}”. You see every change and decide.`
                ) : (
                  <>
                    Allow it on the Mac first: <code>{allowChangesCommand(chosenProject.name)}</code>
                  </>
                )
              }
              icon={<EditIcon size={20} />}
              checked={choices.changeFiles && chosenProject.changes}
              disabled={!chosenProject.changes}
              onChange={(changeFiles) => onChange({ changeFiles })}
            />
            {chosenProject.changes && sendsText && (
              <p className="option-card-desc">
                ChatGPT cannot open the folder. The app sends it the files it needs as text.
              </p>
            )}
            {chosenProject.changes &&
              sayFilesAsText(getsText, providers).map((words) => (
                <p key={words} className="option-card-desc">
                  {words}
                </p>
              ))}
            {chosenProject.changes && choices.changeFiles && !canWrite && (
              <p className="notice-box">To get changes, ask one AI or the team.</p>
            )}
          </div>
        )}

        {!isApart && connections}

        {servicesOn.length > 0 && sources.length > 1 ? (
          <p className="notice-box">With {joinNames(sources)} on, text from one could end up in the other.</p>
        ) : (
          choices.webAccess &&
          chosenProject && (
            <p className="notice-box">
              With web search and files both on, text from files could end up in searches.
            </p>
          )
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
                  <AiDoor agent={state.agentId}>
                    <AgentMark agentId={state.agentId} />
                    <span className="agent-name-tag">{agentName(state.agentId)}</span>
                  </AiDoor>
                  <span className="access-agent-states">
                    <AccessState label="Web search" block={state.web} />
                    <AccessState label="Files" block={state.files} yes={state.filesAsText ? 'as text' : 'yes'} />
                    {state.changes !== undefined && <AccessState label="Changes" block={state.changes} />}
                    {services?.overview &&
                      servicesOn.map((one) => (
                        <AccessState key={one.id} label={one.name} block={blockOf(state.agentId, one, services.overview!)} />
                      ))}
                    {isInIt && workspace.overview && (
                      <AccessState
                        label="Workspace"
                        block={
                          areAllOff ? 'all_off' : keptOut(state.agentId) ? 'unread' : workspaceBlock(state.agentId, workspace.overview, providers)
                        }
                      />
                    )}
                    {inIt.filter(({ agentId }) => agentId === state.agentId).map(({ files, changes }) => (
                      <Fragment key="project">
                        <AccessState label="Files" block={files} />
                        {changes !== undefined && files === null && <AccessState label="Changes" block={changes} />}
                      </Fragment>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn-secondary" onClick={onOpenAis}>
            Change this under Your AIs
          </button>
        </section>

        <p className="option-card-desc">
          {NEVER_COMMANDS}
          {isInIt && ' In the workspace they run what they want, closed off from your Mac.'}
          {answering && ' The answer being written now keeps what it started with. Lower limits under Your AIs count at once.'}
          {answering && services?.overview && services.overview.connections.length > 0 && ' So does switching a connection off.'}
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

function AccessState({ label, block, yes = 'yes' }: { label: string; block: AccessBlock; yes?: string }) {
  if (block === 'not_chosen') return null;
  return (
    <span className={block ? 'access-state blocked' : 'access-state allowed'}>
      {block ? <BlockedIcon size={14} /> : <CheckIcon size={14} />}
      <span>
        {label}: {block ? BLOCK_REASONS[block] : yes}
      </span>
    </span>
  );
}
