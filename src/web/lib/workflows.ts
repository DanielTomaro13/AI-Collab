import type { LibraryEntry } from '../../shared/library.js';
import type { ProviderHealth, ProviderId } from '../../shared/types.js';
import type { UsageOverview } from '../../shared/usage.js';
import { castWorkflow, orderAgents, type Cast } from '../../shared/workflows.js';
import { listReadyProviders } from './format.js';

/** Who would do which step if the workflow began now. `agents` goes along, so that it begins like this. */
export function castNow(
  { item }: LibraryEntry,
  providers: ProviderHealth[],
  usage: UsageOverview | null,
): { agents: ProviderId[]; cast: Cast } {
  const agents = orderAgents(item.prefer, listReadyProviders(providers), usage ?? { providers: [] });
  return { agents, cast: castWorkflow(item.steps ?? [], agents) };
}
