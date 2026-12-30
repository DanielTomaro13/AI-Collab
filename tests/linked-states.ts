import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import { linkedHealth, type LinkedState } from '../src/shared/linked.js';
import { isBuiltIn, type LinkedId, type ProviderHealth, type ProviderId } from '../src/shared/types.js';

/** What a look at them would find now. The trial app itself never finds a linked AI away. */
export function setStates(adapters: AdapterRegistryLike, states: Partial<Record<LinkedId, LinkedState>>): void {
  const [healthOf, linkedOf] = [adapters.getHealth.bind(adapters), adapters.getLinkedHealth.bind(adapters)];
  const now = (health: ProviderHealth): ProviderHealth => {
    const state = health.linked && states[health.linked.id];
    return state ? linkedHealth({ ...health.linked!, state }) : health;
  };
  adapters.getHealth = async (id, look) => now(await healthOf(id, look));
  adapters.getLinkedHealth = async (look) => (await linkedOf(look)).map(now);
}

/** Only these of the four can answer. The others are at a limit. */
export function onlyReady(adapters: AdapterRegistryLike, ready: readonly ProviderId[]): void {
  const healthOf = adapters.getHealth.bind(adapters);
  adapters.getHealth = async (id, look) => {
    const health = await healthOf(id, look);
    return !isBuiltIn(id) || ready.includes(id) ? health : { ...health, ready: false, circuitState: 'open_quota' };
  };
}
