import { useState } from 'react';
import { stateWords } from '../../../shared/linked.js';
import { isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId, type TransportMode } from '../../../shared/types.js';
import { aiState, atWorkWords, type AtWork } from '../../lib/ais.js';
import { isSetUp } from '../../lib/format.js';
import { AIS_COMMAND } from '../../lib/linked.js';
import type { Toast } from '../../lib/use-library-entries.js';
import { AgentMark } from '../AgentMark.js';
import { LinkedSwitch } from '../LinkedAis.js';
import { ProviderReconnect } from '../ProviderReconnect.js';
import { WithCode } from '../WithCode.js';
import { HowToAdd } from './AddAnAi.js';

const TRANSPORT_WORDS: Record<TransportMode, string> = {
  'cli-oneshot': 'Your subscription',
  'acp-stdio': 'Your subscription',
  api: 'Paid API',
  linked: 'Linked by you',
  mock: 'Practice answers',
};

const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** Looks again at all of them, because the Mac looks at all of them at once. */
export function CheckAgain({ onCheckAgain, onToast }: { onCheckAgain: () => Promise<boolean>; onToast: Toast }) {
  const [checking, setChecking] = useState(false);
  return (
    <button
      type="button"
      className="pill-btn"
      disabled={checking}
      onClick={() => {
        setChecking(true);
        void onCheckAgain()
          .then((done) => onToast(done ? 'Checked again' : 'Could not reach your Mac, so nothing was checked.'))
          .finally(() => setChecking(false));
      }}
    >
      Check again
    </button>
  );
}

interface AiStateProps {
  agent: ProviderId;
  providers: ProviderHealth[];
  work: AtWork | null;
  onCheckAgain: () => Promise<boolean>;
  onReconnect: (id: ProviderId) => Promise<void>;
  onSwitchLinked: (id: LinkedId, isOn: boolean) => Promise<void>;
  onOpenThread: (threadId: string, messageId?: string) => void;
  onToast: Toast;
}

/** Whether it can answer now, and if not, what helps. */
export function AiState({ agent, providers, work, onCheckAgain, onReconnect, onSwitchLinked, onOpenThread, onToast }: AiStateProps) {
  const health = providers.find(({ provider }) => provider === agent);
  const linked = health?.linked;
  const state = aiState(agent, providers, null);
  const words = !linked ? (state?.words ?? 'Loading…') : linked.isTested ? stateWords(linked) : 'Not tested yet. Test it on your Mac.';
  const isThere = health !== undefined && (linked !== undefined || isSetUp(health));

  return (
    <section className="settings-card" aria-label="Can it answer now">
      {linked && <LinkedSwitch ai={linked} onSwitch={onSwitchLinked} />}
      <div className="settings-row ai-now">
        {!linked && <AgentMark agentId={agent} size={28} />}
        <span className="row-text">
          <strong className={`ai-state ${state?.tone ?? 'offline'}`}>{words}</strong>
          {isThere && !linked && (
            <span className="option-card-desc">
              {TRANSPORT_WORDS[health.transport]}. Checked {clock(health.lastCheckedAt)}
            </span>
          )}
        </span>
        <CheckAgain onCheckAgain={onCheckAgain} onToast={onToast} />
      </div>
      {isThere && !linked && health.detail && health.transport !== 'mock' && (
        <span className="option-card-desc">
          <WithCode text={health.detail} />
        </span>
      )}
      {work && (
        <div className="settings-row">
          <span className="row-text ai-works">{atWorkWords(work)}</span>
          <button type="button" className="pill-btn" onClick={() => onOpenThread(work.threadId, work.messageId ?? undefined)}>
            Open
          </button>
        </div>
      )}
      {health && <ProviderReconnect providers={[health]} onReconnect={onReconnect} />}
      {health && !isThere && <HowToAdd agent={agent} />}
      {!isBuiltIn(agent) && providers.length > 0 && !linked && (
        <span className="option-card-desc">
          To link it again, use <code>{AIS_COMMAND}</code> on your Mac.
        </span>
      )}
    </section>
  );
}
