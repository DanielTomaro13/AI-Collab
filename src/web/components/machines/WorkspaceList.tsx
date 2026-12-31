import { useState } from 'react';
import { MACHINE_LIMITS, MACHINES_COMMAND, type MachinesOverview, type MachineView, type MachineWait } from '../../../shared/machines.js';
import type { ProviderHealth } from '../../../shared/types.js';
import { agentName, formatMoment } from '../../../shared/wording.js';
import { machinesApi } from '../../lib/api-machines.js';
import { allowedAgents, describeState, describeUnused, formatSize, isOn, nameAllowed, plainLine, whyStaysClosed, workspaceBlock } from '../../lib/machines.js';
import type { Act } from '../../lib/use-workspaces.js';
import { ChevronIcon } from '../Icons.js';
import { SecondTap } from '../SecondTap.js';
import { WithCode } from '../WithCode.js';
import { useAct } from './use-act.js';

interface WorkspaceListProps {
  overview: MachinesOverview | null;
  providers: ProviderHealth[];
  online: boolean;
  act: Act;
  onOpen: (id: string) => void;
  onToast: (message: string) => void;
}

/** One row for each conversation that has a workspace. */
export function WorkspaceList({ overview, providers, online, act, onOpen, onToast }: WorkspaceListProps) {
  const { busy, run } = useAct(act, onToast);
  const [asking, setAsking] = useState(false);
  if (!overview?.setup) {
    return <p className="option-card-desc">{online ? 'There are no workspaces on this Mac any more.' : 'Needs your Mac.'}</p>;
  }
  const { setup, machines, waits, bytes } = overview;
  const now = Date.now();
  const tooOld = allowedAgents(overview).filter((id) => workspaceBlock(id, overview, providers) === 'too_old');
  const closed = whyStaysClosed(setup);
  const goesOn = waits.length > 0 || machines.some(({ state }) => isOn(state));
  return (
    <>
      <p className="option-card-desc">
        On your Mac. {setup.agents.length > 0 ? `For ${nameAllowed(overview)}.` : 'No AI may use one.'} Each conversation has its own, with its
        own files, and one is awake at a time.
      </p>
      {!setup.isOn && (
        <p className="notice-box" role="status">
          <WithCode text={`Workspaces are switched off. Everything in them stays. Switch them on again on your Mac: \`${MACHINES_COMMAND}\``} />
        </p>
      )}
      {setup.isOn && closed && (
        <div className="notice-box machine-lines">
          <span role="status">
            <WithCode text={closed} />
          </span>
          <button
            type="button"
            className="btn-secondary"
            disabled={!online || busy !== null || machines.some(({ state }) => state === 'working' || state === 'waking')}
            onClick={() => void run('check', machinesApi.check)}
          >
            {busy === 'check' ? 'Checking…' : 'Check again'}
          </button>
        </div>
      )}
      {tooOld.map((id) => (
        <p key={id} className="notice-box" role="status">
          {agentName(id)} has to be updated first. Until then it answers without the workspace.
        </p>
      ))}

      <section className="settings-card" aria-label="Your workspaces">
        {machines.length === 0 ? (
          <span className="option-card-desc">
            None yet. Switch “Workspace” on in a conversation, under “What agents can use here”, and ask your question.
          </span>
        ) : (
          <ul className="plain-list ai-rows">
            {machines.map((one) => (
              <li key={one.id}>
                <Row machine={one} waits={waits.filter(({ threadId }) => threadId === one.threadId)} now={now} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        )}
        {waits
          .filter(({ threadId }) => !machines.some((one) => one.threadId === threadId))
          .map(({ runId, agent }) => (
            <p key={runId} className="option-card-desc" role="status">
              {agentName(agent)} waits for a new workspace.
            </p>
          ))}
        <div className="settings-row">
          <span className="option-card-desc">
            Together {formatSize(bytes)} of the {formatSize(MACHINE_LIMITS.allBytes)} they may take.
          </span>
          {goesOn && (
            <button
              type="button"
              className="btn-danger"
              disabled={!online || busy !== null}
              onClick={() => void run('stop', machinesApi.stopAll, 'Everything there has stopped.')}
            >
              {busy === 'stop' ? 'Stopping…' : 'Stop everything'}
            </button>
          )}
        </div>
      </section>

      {setup.isOn &&
        (asking ? (
          <SecondTap
            question="Switch all workspaces off?"
            yes="Switch off"
            danger
            onYes={() => {
              setAsking(false);
              void run('off', () => machinesApi.lower({ isOn: false }), 'Workspaces are off.');
            }}
            onNo={() => setAsking(false)}
          >
            What works there stops, and no AI can use one. Everything in them stays. Only your Mac can switch them on again.
          </SecondTap>
        ) : (
          <button type="button" className="btn-secondary machine-alone" disabled={!online || busy !== null} onClick={() => setAsking(true)}>
            Switch all off
          </button>
        ))}
      <p className="option-card-desc">
        Here you can only allow less. To allow more, use your Mac: <code>{MACHINES_COMMAND}</code>
      </p>
    </>
  );
}

function Row({ machine, waits, now, onOpen }: { machine: MachineView; waits: MachineWait[]; now: number; onOpen: (id: string) => void }) {
  const { id, title, state, work, bytes, usedAt, offersDelete } = machine;
  const last = offersDelete ? describeUnused(machine, now) : `Last used ${formatMoment(usedAt, now)}`;
  const does = state === 'working' && work?.why ? plainLine(work.why) : waits[0] ? `${agentName(waits[0].agent)} waits for it` : null;
  return (
    <button type="button" className="ai-row" onClick={() => onOpen(id)}>
      <span className="ai-row-text">
        <span className="ai-row-head">
          <span className="option-card-title">{title}</span>
          <span className={state === 'working' ? 'ai-state working' : state === 'away' ? 'ai-state cooldown' : 'ai-state'}>{describeState(machine)}</span>
        </span>
        <span className="option-card-desc">
          {does ?? last} · {formatSize(bytes)}
          {!does && offersDelete && '. You could delete it.'}
        </span>
      </span>
      <ChevronIcon size={18} className="ai-row-go" />
    </button>
  );
}
