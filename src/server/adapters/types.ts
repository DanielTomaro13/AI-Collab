import type {
  AdapterEvent,
  AdapterTurnRequest,
  ProviderCapabilities,
  ProviderHealth,
  ProviderId,
  TransportMode,
} from '../../shared/types.js';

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
  /** The user asked for this provider's turn (Retry, or a prompt sent only to it). */
  userInitiated?: boolean;
}

export interface AdapterRegistryLike {
  getCapabilities(provider: ProviderId): ProviderCapabilities;
  getConfiguredTransport(provider: ProviderId): TransportMode;
  hasApiFallback(provider: ProviderId): boolean;
  getHealth(provider: ProviderId, forceRefresh?: boolean): Promise<ProviderHealth>;
  getAllHealth(forceRefresh?: boolean): Promise<ProviderHealth[]>;
  isUsable(provider: ProviderId, forceApiFallback?: boolean): Promise<{ ok: boolean; code?: string; message?: string; resetsAtMs?: number }>;
  peekCircuit?(provider: ProviderId): { allowed: boolean; state: string };
  streamTurn(opts: StreamWithControlOptions): AsyncGenerator<AdapterEvent, void, void>;
  resetCircuit(provider: ProviderId): void;
  dispose(): Promise<void>;
}
