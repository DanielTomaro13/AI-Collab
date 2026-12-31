import { MACHINES_COMMAND, type MachinesOverview } from '../../../shared/machines.js';
import { describeAll, nameAllowed } from '../../lib/machines.js';
import { CommandLine } from '../connections/CommandLine.js';
import { ChevronIcon } from '../Icons.js';

/** At the very end of "Your AIs", folded. It is the only thing about workspaces that somebody sees who has none. */
export function GiveThemOne() {
  return (
    <details className="fold give-them-one">
      <summary>
        Give them a computer of their own
        <ChevronIcon className="chevron" />
      </summary>
      <div className="fold-body">
        <p className="option-card-desc">
          There they can install, run and save things, closed off from your Mac. You set it up on your Mac:
        </p>
        <CommandLine command={MACHINES_COMMAND} />
      </div>
    </details>
  );
}

/** Between what they all know and the folders, once it was set up. */
export function TheirComputer({ overview, onOpen }: { overview: MachinesOverview; onOpen: () => void }) {
  if (!overview.setup) {
    return overview.isElsewhere ? (
      <section className="settings-card" aria-label="Their computer">
        <h3 className="card-heading">Their computer</h3>
        <span className="option-card-desc">Not on this Mac. Make it again:</span>
        <CommandLine command={MACHINES_COMMAND} />
      </section>
    ) : null;
  }
  const names = nameAllowed(overview);
  return (
    <section className="settings-card" aria-label="Their computer">
      <h3 className="card-heading">Their computer</h3>
      <ul className="plain-list ai-rows">
        <li>
          <button type="button" className="ai-row" onClick={onOpen}>
            <span className="ai-row-text">
              <span className="ai-row-head">
                <span className="option-card-title">Workspaces</span>
                <span className={isAtWork(overview) ? 'ai-state working' : 'ai-state'}>{describeAll(overview)}</span>
              </span>
              <span className="option-card-desc">On your Mac. {names ? `For ${names}.` : 'No AI may use one.'}</span>
            </span>
            <ChevronIcon size={18} className="ai-row-go" />
          </button>
        </li>
      </ul>
    </section>
  );
}

const isAtWork = ({ setup, machines }: MachinesOverview): boolean => setup?.isOn === true && machines.some(({ state }) => state === 'working');
