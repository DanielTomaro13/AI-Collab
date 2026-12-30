import type { ProviderId } from './types.js';

/** One subscription limit, such as Claude's five-hour or weekly window. */
export interface UsageWindow {
  /** Stable key from the provider, such as `five_hour`. */
  key: string;
  /** Short name for people, such as `5 hours` or `Week`. */
  label: string;
  /** Share used, 0 to 1. Null when the provider only reports a reset time. */
  utilization: number | null;
  resetsAtMs: number | null;
  updatedAt: number;
}

export interface ProviderUsage {
  provider: ProviderId;
  windows: UsageWindow[];
  /** What this app sent and received in the last seven days. */
  last7Days: { messages: number; inputTokens: number; outputTokens: number; costUsd?: number };
  /** True when "refresh" can ask the provider's CLI for current figures. */
  canRefresh: boolean;
  /** Why there are no figures, in plain words. */
  note?: string;
}

export interface UsageOverview {
  providers: ProviderUsage[];
  /** Linked AIs, in a list of their own because older apps know only the four. They have no windows. */
  linked?: ProviderUsage[];
}

/** Auto avoids making a provider the lead above this share of any window. */
export const HIGH_USAGE = 0.85;
