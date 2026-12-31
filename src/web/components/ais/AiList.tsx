import type { ProviderHealth, ProviderId } from '../../../shared/types.js';
import { agentName } from '../../../shared/wording.js';
import { listAvailableAgents } from '../../lib/format.js';
import { AgentMark } from '../AgentMark.js';

/** The first page of "Your AIs": each AI, and what they all know. */
export function AiList({
  providers,
  onShowAi,
  onShowMemory,
  onOpenAboutYou,
}: {
  providers: ProviderHealth[];
  onShowAi: (id: ProviderId) => void;
  onShowMemory: () => void;
  onOpenAboutYou: () => void;
}) {
  return (
    <>
      {listAvailableAgents(providers).map((id) => (
        <button key={id} type="button" className="option-card with-mark" onClick={() => onShowAi(id)}>
          <AgentMark agentId={id} size={28} />
          <span className="option-card-title">{agentName(id)}</span>
        </button>
      ))}
      <button type="button" className="option-card" onClick={onOpenAboutYou}>
        <span className="option-card-title">About you and your projects</span>
      </button>
      <button type="button" className="option-card" onClick={onShowMemory}>
        <span className="option-card-title">Remembered</span>
      </button>
    </>
  );
}
