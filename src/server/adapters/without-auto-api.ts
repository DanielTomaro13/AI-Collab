import type { AdapterRegistryLike } from './types.js';

/** The same agents, but a turn that meets a limit ends there instead of going on over a paid API. */
export function withoutAutoApi(adapters: AdapterRegistryLike): AdapterRegistryLike {
  return Object.create(adapters, {
    streamTurn: {
      value: (opts: Parameters<AdapterRegistryLike['streamTurn']>[0]) =>
        adapters.streamTurn({ ...opts, noAutoApi: true }),
    },
  }) as AdapterRegistryLike;
}
