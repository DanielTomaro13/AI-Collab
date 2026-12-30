import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import { sayBesideAsk } from '../lib/linked.js';

/** Below buttons that ask an agent at once: which of them send the question to a company. */
export function AskingCosts({ agents, providers }: { agents: ProviderId[]; providers: ProviderHealth[] }) {
  const words = sayBesideAsk(agents, providers);
  return words && <span className="option-card-desc asking-costs">{words}</span>;
}
