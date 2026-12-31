import { isSetUp } from '../../shared/readiness.js';
import { isBuiltIn, PROVIDER_IDS, type BuiltInId, type ProviderId } from '../../shared/types.js';
import { agentName, joinNames } from '../../shared/wording.js';
import { AdapterRegistry } from '../adapters/registry.js';
import { machineSince } from '../adapters/turn-gateway.js';
import type { AppConfig } from '../config.js';

/** An AI that is set up on this Mac, and whether its program can work in a workspace. */
export interface AiHere {
  id: ProviderId;
  can: 'yes' | 'too_old';
}

/** The app itself keeps these. Here nobody asks anything, so nothing is written down. */
const registryFor = (config: AppConfig): AdapterRegistry =>
  new AdapterRegistry({
    config,
    circuitStore: { getCircuitState: () => undefined, upsertCircuitState: (row) => ({ ...row, updatedAt: Date.now() }) },
  });

/** Those who could use one. Not among them: who is not set up here, who answers through a paid API, and linked AIs. */
export async function aisHere(config: AppConfig, registry = registryFor(config)): Promise<AiHere[]> {
  const all = await Promise.all(
    PROVIDER_IDS.map(async (id): Promise<AiHere[]> => {
      const health = await registry.getHealth(id);
      const { machine } = registry.getCapabilities(id);
      return machine && isSetUp(health) && !registry.costsMoney(id) ? [{ id, can: machine }] : [];
    }),
  );
  return all.flat();
}

const UPDATES: Partial<Record<BuiltInId, string>> = { claude: 'claude update', antigravity: 'agy update', grok: 'grok update' };

/** What the owner does about programs that are too old. Null: none of them is. */
export function updateWords(ids: readonly ProviderId[]): string | null {
  const old = ids.filter(isBuiltIn);
  if (old.length === 0) return null;
  const lines = old.flatMap((id) => UPDATES[id] ?? []);
  const needs = old.map((id) => `${agentName(id)} ${machineSince(id)} or newer`);
  return `${joinNames(old.map(agentName))} ${old.length === 1 ? 'has' : 'have'} to be updated first. A workspace needs ${joinNames(needs)}.${lines.length > 0 ? ` In the Terminal: ${lines.join(' and then ')}` : ''}`;
}
