import { useContext, useRef, useState } from 'react';
import { MACHINES_COMMAND } from '../../../shared/machines.js';
import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { machinesApi } from '../../lib/api-machines.js';
import { workspaceBlock } from '../../lib/machines.js';
import { WorkspaceHere } from '../../lib/use-workspaces.js';
import { SecondTap } from '../SecondTap.js';
import { useAct } from './use-act.js';

interface AiWorkspaceProps {
  agent: ProviderId;
  health: ProviderHealth | undefined;
  onToast: (message: string) => void;
}

/** The last row of "What it may use". Without a workspace on this Mac there is none. */
export function AiWorkspace({ agent, health, onToast }: AiWorkspaceProps) {
  const { overview, act } = useContext(WorkspaceHere);
  const [asking, setAsking] = useState(false);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const { busy, run } = useAct(act, onToast);
  if (!overview?.setup) return null;
  const name = agentName(agent);
  const block = workspaceBlock(agent, overview, health ? [health] : []);
  const isAllowed = overview.setup.agents.includes(agent);

  const takeAway = async () => {
    setAsking(false);
    const worked = await run('take', () => machinesApi.lower({ withoutAgents: [agent] }), `${name} cannot use a workspace any more.`);
    // The button that had the focus is gone.
    if (worked) titleRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="ai-use-row">
      {asking ? (
        <SecondTap question={`Take the workspace away from ${name}?`} yes="Take away" danger onYes={() => void takeAway()} onNo={() => setAsking(false)}>
          If it works in one now, it stops. The files stay. Only your Mac can give it back.
        </SecondTap>
      ) : (
        <div className="settings-row">
          <span className="row-text">
            <h4 ref={titleRef} className="option-card-title" tabIndex={-1}>
              Workspace
            </h4>
            <span className="option-card-desc">
              {block === 'linked' ? (
                'It cannot use a workspace.'
              ) : !isAllowed ? (
                <>
                  Allow it on your Mac: <code>{MACHINES_COMMAND}</code>
                </>
              ) : block === 'too_old' ? (
                `May use it. But ${name} has to be updated first.`
              ) : block === 'paid' ? (
                'May use it, but not over the paid API.'
              ) : block === 'connection' ? (
                'May use it, but not with this connection.'
              ) : overview.setup.isOn ? (
                'May use it, where you switch it on.'
              ) : (
                'May use it, but workspaces are switched off.'
              )}
            </span>
          </span>
          {isAllowed && (
            <button type="button" className="pill-btn" aria-label="Take away: Workspace" disabled={busy !== null} onClick={() => setAsking(true)}>
              Take away
            </button>
          )}
        </div>
      )}
    </div>
  );
}
