import { agentName } from '../../shared/wording.js';
import type { ProviderId } from '../../shared/types.js';
import { AgentMark } from './AgentMark.js';

/** A linked AI in a row of agents. Its mark and the place beside its name tell it apart from the four. */
export function LinkedPill({ id, line }: { id: ProviderId; line: string }) {
  return (
    <span className="readiness-pill linked">
      <AgentMark agentId={id} size={18} />
      <bdi>{agentName(id)}</bdi>
      <span className="role-pill">{line}</span>
    </span>
  );
}
