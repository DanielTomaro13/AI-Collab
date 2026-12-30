import { goneHealth, linkedHealth, type LinkedAnswer, type LinkedState, type LinkedView } from '../../shared/linked.js';
import type { LinkedMention } from '../../shared/mentions.js';
import type { AgentMap, LinkedId, ProviderAdapter, ProviderHealth, ProviderId, QualityTier } from '../../shared/types.js';
import type { ProviderCircuitRecord } from '../db/repo.js';
import { MockProviderAdapter } from '../adapters/mock.js';
import type { DbClient } from '../db/client.js';
import { LinkedAdapter } from './adapter.js';
import { askServer } from './ask.js';
import type { LinkedLimits } from './asking.js';
import { roomFor } from './fit.js';
import { openLink } from './link.js';
import { LinkedStore } from './store.js';
import type { LinkedAi } from './types.js';
import { goneOf, serverOf, viewOf } from './view.js';

const LOOK_MS = 1_500;
/** A look counts so long. A computer that did not answer is looked at again sooner, because its owner may switch it on now. */
const LOOK_COUNTS_MS = { there: 45_000, away: 10_000 } as const;

export interface LinkedAisOptions {
  db: DbClient;
  dataDir: string;
  /** Answers come from a stand-in: no file, no network, and everybody who is switched on is ready. */
  isMock: boolean;
  /** Tokens that the app sends to a company at once. */
  contextBudgetTokens: number;
  /** How the last answers of a company went. */
  circuit(id: LinkedId): Pick<ProviderCircuitRecord, 'state' | 'resetsAtMs' | 'cooldownUntilMs'>;
  /** Adapters to use instead (for tests). */
  overrides?: AgentMap<ProviderAdapter>;
  limits?: Partial<LinkedLimits>;
}

/** What the last look at an own computer or the last question to it said. */
interface Look {
  isThere: boolean;
  at: number;
}

/** The linked AIs for the registry of the agents: who is there, how they are, and one adapter for each. */
export class LinkedAis {
  readonly store: LinkedStore;
  private readonly adapters = new Map<LinkedId, ProviderAdapter>();
  /** By server, because two AIs can be on one. */
  private readonly looks = new Map<string, Look>();
  private readonly looking = new Map<string, Promise<void>>();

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
  async health(id: LinkedId, look = false): Promise<ProviderHealth> {
    const ai = this.get(id);
    if (ai) await this.lookAt(ai, look);
    return this.known(id);
  }

  /** One short request to an own computer. No company ever hears that somebody is there. */
  private async lookAt(ai: LinkedAi, isNow: boolean): Promise<void> {
    const server = serverOf(ai);
    if (!server || this.isPlayed(ai.id)) return;
    const last = this.looks.get(server);
    if (last && !isNow && Date.now() - last.at < LOOK_COUNTS_MS[last.isThere ? 'there' : 'away']) return;
    const link = openLink(this.o, ai.id);
    if ('why' in link) return;
    let running = this.looking.get(server);
    if (!running) {
      running = askServer(link, ai.speaks === 'ollama' ? '/api/version' : '/models', {
        signal: AbortSignal.timeout(LOOK_MS),
        ...(ai.speaks === 'ollama' ? { fromTop: true } : {}),
      }).then(
        (response) => {
          // Whatever it says, it is there.
          response.body.destroy();
          this.saw(server, true);
        },
        () => this.saw(server, false),
      );
      this.looking.set(server, running);
      void running.finally(() => this.looking.delete(server));
    }
    await running;
  }

  private saw(server: string, isThere: boolean): void {
    this.looks.set(server, { isThere, at: Date.now() });
  }

  /** The owner wants to know it anew. */
  forget(id: LinkedId): void {
    const ai = this.get(id);
    const server = ai && serverOf(ai);
    if (server) this.looks.delete(server);
  }

  /** Its answers come from somewhere else, so there is no file and nothing to look at. */
  private isPlayed(id: LinkedId): boolean {
    return this.o.isMock || this.o.overrides?.[id] !== undefined;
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
      : new LinkedAdapter(id, {
          db: this.o.db,
          dataDir: this.o.dataDir,
          contextBudgetTokens: this.o.contextBudgetTokens,
          health: (one) => this.known(one),
          onSeen: (one, isThere) => {
            const server = serverOf(this.get(one) ?? { place: 'company', address: null });
            if (server) this.saw(server, isThere);
          },
          ...(this.o.limits ? { limits: this.o.limits } : {}),
        });
    this.adapters.set(id, adapter);
    return adapter;
  }

  allAdapters(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  private stateOf(ai: LinkedAi): { state: LinkedState; untilMs?: number } {
    if (!ai.isOn) return { state: 'off' };
    if (!this.isPlayed(ai.id)) {
      const link = openLink(this.o, ai.id);
      if ('why' in link) return { state: link.why === 'gone' ? 'not_here' : link.why };
      const server = serverOf(ai);
      if (server && this.looks.get(server)?.isThere === false) return { state: 'away' };
    }
    return ai.place === 'company' ? this.stateOfCompany(ai.id) : { state: 'ready' };
  }

  private stateOfCompany(id: LinkedId): { state: LinkedState; untilMs?: number } {
    const { state, resetsAtMs, cooldownUntilMs } = this.o.circuit(id);
    const untilMs = resetsAtMs ?? cooldownUntilMs ?? undefined;
    if (state === 'open_auth') return { state: 'key' };
    if (state === 'open_quota') return { state: 'no_credit', ...(untilMs ? { untilMs } : {}) };
    if (state === 'open_infra') return { state: 'rest', ...(untilMs ? { untilMs } : {}) };
    return { state: 'ready' };
  }
}
