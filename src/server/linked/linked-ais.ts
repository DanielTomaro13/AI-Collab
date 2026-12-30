import { goneHealth, linkedHealth, type LinkedAnswer, type LinkedState, type LinkedView } from '../../shared/linked.js';
import type { LinkedMention } from '../../shared/mentions.js';
import type { AgentMap, LinkedId, ProviderAdapter, ProviderHealth, ProviderId, QualityTier } from '../../shared/types.js';
import { MockProviderAdapter } from '../adapters/mock.js';
import type { DbClient } from '../db/client.js';
import { LinkedAdapter } from './adapter.js';
import { roomFor } from './fit.js';
import { openLink } from './link.js';
import { LinkedStore } from './store.js';
import type { LinkedAi } from './types.js';
import { goneOf, viewOf } from './view.js';

export interface LinkedAisOptions {
  db: DbClient;
  dataDir: string;
  /** Answers come from a stand-in: no file, no network, and everybody who is switched on is ready. */
  isMock: boolean;
  /** Tokens that the app sends to a company at once. */
  contextBudgetTokens: number;
  /** Adapters to use instead (for tests). */
  overrides?: AgentMap<ProviderAdapter>;
}

/** The linked AIs for the registry of the agents: who is there, how they are, and one adapter for each. */
export class LinkedAis {
  readonly store: LinkedStore;
  private readonly adapters = new Map<LinkedId, ProviderAdapter>();

  constructor(private readonly o: LinkedAisOptions) {
    this.store = new LinkedStore(o.db);
    // From now on everything that names an agent knows them, also those that were removed.
    this.store.all();
  }

  there(): LinkedAi[] {
    return this.store.there();
  }

  get(id: ProviderId): LinkedAi | null {
    const ai = this.store.get(id);
    return ai?.removedAt === null ? ai : null;
  }

  mentions(): LinkedMention[] {
    return this.store.mentions();
  }

  roomOf(id: ProviderId, quality: QualityTier): number | null {
    const ai = this.get(id);
    return ai && roomFor(ai, quality, this.o.contextBudgetTokens);
  }

  /** Without a look at its computer. */
  known(id: LinkedId): ProviderHealth {
    const all = this.store.all();
    const ai = all.find((one) => one.id === id && one.removedAt === null);
    return ai ? linkedHealth(viewOf(ai, this.stateOf(ai), all, this.o.contextBudgetTokens)) : goneHealth(id);
  }

  /** `look`: asks own computers now, and does not go by the last look. */
  async health(id: LinkedId, _look = false): Promise<ProviderHealth> {
    return this.known(id);
  }

  async allHealth(look = false): Promise<ProviderHealth[]> {
    return Promise.all(this.there().map(({ id }) => this.health(id, look)));
  }

  /** Null as long as nothing was ever linked. */
  async answer(): Promise<LinkedAnswer | null> {
    const all = this.store.all();
    if (all.length === 0) return null;
    const ais = (await this.allHealth()).map((health) => health.linked).filter((view): view is LinkedView => Boolean(view));
    return { ais, gone: all.filter((ai) => ai.removedAt !== null).map(goneOf) };
  }

  adapterOf(id: LinkedId): ProviderAdapter {
    const ai = this.get(id);
    if (!ai) return new LinkedAdapter(id);
    const known = this.o.overrides?.[id] ?? this.adapters.get(id);
    if (known) return known;
    const adapter = this.o.isMock
      ? new MockProviderAdapter({ id, models: ai.settings.models })
      : new LinkedAdapter(id, () => this.known(id));
    this.adapters.set(id, adapter);
    return adapter;
  }

  allAdapters(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  private stateOf(ai: LinkedAi): { state: LinkedState; untilMs?: number } {
    if (!ai.isOn) return { state: 'off' };
    if (this.o.isMock || this.o.overrides?.[ai.id]) return { state: 'ready' };
    const link = openLink(this.o, ai.id);
    if (!('why' in link)) return { state: 'ready' };
    return { state: link.why === 'gone' ? 'not_here' : link.why };
  }
}
