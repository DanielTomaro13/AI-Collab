import type {
  AdapterEvent,
  AdapterTurnRequest,
  ProviderCapabilities,
  ProviderHealth,
  ProviderId,
  TransportMode,
} from '../../shared/types.js';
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
  getConfiguredTransport(provider: ProviderId): TransportMode;
  hasApiFallback(provider: ProviderId): boolean;
  getHealth(provider: ProviderId, forceRefresh?: boolean): Promise<ProviderHealth>;
  getAllHealth(forceRefresh?: boolean): Promise<ProviderHealth[]>;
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
