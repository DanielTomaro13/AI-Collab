import { useState } from 'react';
import { MACHINES_COMMAND, type MachinesOverview } from '../../../shared/machines.js';
import { whyStaysClosed } from '../../lib/machines.js';
import type { ProjectState } from '../../lib/use-project.js';
import { SwitchRow } from '../Choices.js';
import { WorkspaceIcon } from '../Icons.js';
import { WithCode } from '../WithCode.js';

/** How the open conversation, or the next one, stands with its workspace. */
export interface WorkspaceChoice {
  overview: MachinesOverview | null;
  isOn: boolean;
  /** What is known about the owner goes along. */
  knowsYou: boolean;
  /** It was asked with the workspace before, so no folder and no connection may be read here any more. */
  wasUsed: boolean;
  /** What was used here that never goes together with a workspace. */
  otherUsed: string | null;
  /** Something was said here before the workspace was on. */
  hasSaid: boolean;
  /** The way that is chosen for the next question uses it. */
  isAsked: boolean;
  /** The Mac can be reached. */
  online: boolean;
  onSwitch: (isOn: boolean) => void;
  onLetIn: (knowsYou: boolean) => void;
  /** The copy of a folder in it. */
  project: ProjectState;
  /** Something is being written here with the workspace. */
  isAnswering: boolean;
  /** To the place where this device is set up for a yes. */
  onSetUpYes: () => void;
  onToast: (message: string) => void;
  /** Takes along what stands in the message box. */
  onNew: (withWorkspace: boolean) => Promise<void>;
}

/** Whether it is worth a row: it is set up, or this conversation has one. Otherwise nothing says that there is such a thing. */
export const isOffered = ({ overview, isOn, wasUsed }: WorkspaceChoice): boolean => Boolean(overview?.setup) || isOn || wasUsed;

const WHAT_IT_IS = 'A computer of their own on your Mac. They can install and run anything there, without asking you.';

/** In "What agents can use here", below the web search. */
export function WorkspaceRow({ choice }: { choice: WorkspaceChoice }) {
  const { overview, isOn, knowsYou, otherUsed, hasSaid, isAsked, online, onSwitch, onLetIn } = choice;
  if (!isOffered(choice)) return null;
  const isAllowed = overview === null || overview.setup?.isOn === true;
  if (otherUsed !== null && !isOn) {
    return (
      <div className="machine-choice">
        <div className="machine-not-here">
          <WorkspaceIcon size={20} />
          <span className="switch-row-text">
            <span className="option-card-title">Workspace</span>
            <span className="option-card-desc">This conversation has used {otherUsed}, and that could leave from there.</span>
          </span>
        </div>
        {isAllowed && (
          <div>
            <NewOne words="New conversation with the workspace" online={online} onNew={() => choice.onNew(true)} />
          </div>
        )}
      </div>
    );
  }
  const closed = whyStaysClosed(overview?.setup);
  return (
    <div className="machine-choice">
      <SwitchRow
        title="Workspace"
        hint={
          isAllowed ? (
            WHAT_IT_IS
          ) : overview.setup ? (
            <WithCode text={`Workspaces are switched off. Switch them on again on your Mac: \`${MACHINES_COMMAND}\``} />
          ) : (
            <WithCode text={`Not on this Mac. Make it again: \`${MACHINES_COMMAND}\``} />
          )
        }
        icon={<WorkspaceIcon size={20} />}
        checked={isOn}
        disabled={!online || (!isOn && !isAllowed)}
        onChange={onSwitch}
      />
      {isOn && (
        <ul className="plain-list machine-facts">
          <li>
            <span className="option-card-desc">
              {knowsYou ? 'What they know about you goes along.' : 'What they know about you stays out.'}
            </span>
            <button type="button" className="pill-btn" disabled={!online} onClick={() => onLetIn(!knowsYou)}>
              {knowsYou ? 'Keep it out' : 'Let it in'}
            </button>
          </li>
          {hasSaid && (
            <li>
              <span className="option-card-desc">What was already said here goes along.</span>
            </li>
          )}
        </ul>
      )}
      {isOn && !isAsked && <p className="notice-box">To use the workspace, ask one AI or a Relay.</p>}
      {isOn && closed && (
        <p className="notice-box">
          <WithCode text={closed} />
        </p>
      )}
    </div>
  );
}

/**
 * In the place of the connections, while the workspace is on or after it was used. Once it is off, a folder cannot be chosen
 * there either.
 */
export function NotTogether({ choice, hasConnections }: { choice: WorkspaceChoice; hasConnections: boolean }) {
  if (choice.isOn && !hasConnections) return null;
  /** No folder is read here any more, but a copy of one can still go into the workspace. */
  const canGoIn = !choice.isOn && choice.wasUsed && choice.overview?.setup?.isOn === true;
  return (
    <div className="machine-choice">
      <span className="field-label">{choice.isOn ? 'Connections' : hasConnections ? 'Project folder and connections' : 'Project folder'}</span>
      <span className="option-card-desc">
        Not together with the workspace.
        {!choice.wasUsed && ' Switch it off to choose something here.'}
        {canGoIn && ' Switch it on, and a copy of a folder can go into it.'}
      </span>
      {choice.wasUsed && (
        <div>
          <NewOne words="New conversation" online={choice.online} onNew={() => choice.onNew(false)} />
        </div>
      )}
    </div>
  );
}

function NewOne({ words, online, onNew }: { words: string; online: boolean; onNew: () => Promise<void> }) {
  const [isBusy, setIsBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn-secondary"
      disabled={!online || isBusy}
      onClick={() => {
        setIsBusy(true);
        void onNew().finally(() => setIsBusy(false));
      }}
    >
      {words}
    </button>
  );
}
