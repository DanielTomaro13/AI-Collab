import type { LinkedAnswer, Place } from '../../shared/linked.js';
import type { LinkedMention } from '../../shared/mentions.js';
import type {
  AdapterEvent,
  AdapterTurnRequest,
  ProviderCapabilities,
  ProviderHealth,
  ProviderId,
  QualityTier,
  TransportMode,
} from '../../shared/types.js';
import type { LinkedAi } from '../linked/types.js';
import type { UsageAnswer } from './usage-readings.js';

export interface ActiveProcessRegistration {
  pid: number;
  pgid: number;
  runId: string;
  messageId?: string;
  provider: ProviderId;
  cmdBasename: string;
}

export interface ProcessLifecycleCallbacks {
  onSpawn?: (proc: ActiveProcessRegistration) => void;
  onExit?: (pid: number) => void;
}

export interface StreamWithControlOptions {
  request: AdapterTurnRequest;
  messageId?: string;
  forceApiFallback?: boolean;
  /** Uses the subscription or nothing, also where the paid API is switched on as a fallback. */
  neverPaid?: boolean;
  /** The user asked for this provider's turn (Retry, or a prompt sent only to it). */
  userInitiated?: boolean;
  /** The owner is waiting for it now. At a computer with one place it goes before scheduled tasks and workflows. */
  goesFirst?: boolean;
  /** Ends the turn at a limit, also when `AUTO_API_FALLBACK` would go on over the paid API. */
  noAutoApi?: boolean;
  /** Called with true when the turn has to wait for a free place, and with false when it got one. */
  onQueue?: (waiting: boolean) => void;
  /** Asked when a turn got its place after waiting. False: the request is out of date and is not sent. */
  stillFits?: () => boolean;
}

export interface AdapterRegistryLike {
  getCapabilities(provider: ProviderId): ProviderCapabilities;
  /**
   * Finds out which versions the programs of these agents have, as far as `getCapabilities` does not know yet that
   * they can use connections. To be awaited before a run with connections begins. It never takes long and never fails.
   */
  learnVersions?(providers: readonly ProviderId[]): Promise<void>;
  /** `api` means that this agent gets no text of the project. Whether it costs money says `costsMoney`. */
  getConfiguredTransport(provider: ProviderId): TransportMode;
  hasApiFallback(provider: ProviderId): boolean;
  getHealth(provider: ProviderId, forceRefresh?: boolean): Promise<ProviderHealth>;
  /** Of the four that come with the app. */
  getAllHealth(forceRefresh?: boolean): Promise<ProviderHealth[]>;
  /** Of every AI that is linked now. `look`: asks own computers now, and does not go by the last look. */
  getLinkedHealth(look?: boolean): Promise<ProviderHealth[]>;
  /** The four, then the AIs that are linked now, oldest first. */
  ids(): ProviderId[];
  has(provider: ProviderId): boolean;
  /** Whether an answer costs money: over the paid API of one of the four, or from a company that the owner linked. */
  costsMoney(provider: ProviderId): boolean;
  placeOf(provider: ProviderId): Place | 'built-in';
  linkedOf(provider: ProviderId): LinkedAi | null;
  /** For `parseMentions`: what `@` calls linked AIs by, also those that are off or removed. */
  linkedMentions(): LinkedMention[];
  /** What a device learns about them. Null as long as nothing was ever linked. */
  linkedAnswer(): Promise<LinkedAnswer | null>;
  /** Tokens for system prompt and question together. Null for the four, which have no such limit here. */
  roomOf(provider: ProviderId, quality: QualityTier): number | null;
  isUsable(provider: ProviderId, forceApiFallback?: boolean): Promise<{ ok: boolean; code?: string; message?: string; resetsAtMs?: number }>;
  /** Whether the provider rests, why, and until when if that is known. `resetsAtMs` is only set at a limit. */
  peekCircuit?(provider: ProviderId): { allowed: boolean; state: string; untilMs?: number; resetsAtMs?: number };
  streamTurn(opts: StreamWithControlOptions): AsyncGenerator<AdapterEvent, void, void>;
  /** Whether this provider can be asked how much of its plan is left. */
  canAskUsage?(provider: ProviderId): boolean;
  askUsage?(provider: ProviderId): Promise<UsageAnswer>;
  resetCircuit(provider: ProviderId): void;
  dispose(): Promise<void>;
}
