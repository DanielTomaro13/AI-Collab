import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderHealth, ProviderId } from '../src/shared/types.js';
import type { BenchClient } from './client.js';
import { whyLeftOut } from './conversation.js';

/** The app pauses a provider for a minute after repeated failures. A longer pause is not worth waiting for. */
const MAX_PAUSE_MS = 90_000;
const MAX_PAUSES_IN_A_ROW = 3;
const PAUSE_SLACK_MS = 50;
const PROBE_POLL_MS = 500;

export interface ProviderGateOptions {
  client: BenchClient;
  availability: Map<ProviderId, string | null>;
  signal: AbortSignal;
  onNotice?: (text: string) => void;
}

/**
 * Holds tasks back while the app has paused one of their providers, so they are
 * not used up on runs that cannot work. After a pause the app lets one call
 * through first, so only one task may enter until that call has succeeded.
 */
export class ProviderGate {
  private readonly trying = new Set<ProviderId>();
  private readonly pauses = new Map<ProviderId, { count: number; until: number }>();

  constructor(private readonly opts: ProviderGateOptions) {}

  /** Returns a function to call when the task has ended, or the reason to skip the task. */
  async enter(providers: readonly ProviderId[], reasonToSkip: () => string | null): Promise<(() => void) | string> {
    const { client, availability, signal, onNotice } = this.opts;
    let probe = false;
    for (;;) {
      const health = await client.health(probe).catch((): ProviderHealth[] => []);
      let waitMs = 0;
      for (const id of providers) {
        const state = health.find((h) => h.provider === id);
        const leftOut = whyLeftOut(state);
        if (state?.circuitState === 'open_infra') {
          const until = state.cooldownUntilMs ?? Number.POSITIVE_INFINITY;
          const remaining = until - Date.now();
          if (remaining > MAX_PAUSE_MS) return `${id} is ${leftOut!.detail} for longer than ${MAX_PAUSE_MS / 1000} seconds`;
          const isNew = this.pauses.get(id)?.until !== until;
          if (isNew) this.pauses.set(id, { count: (this.pauses.get(id)?.count ?? 0) + 1, until });
          if (this.pauses.get(id)!.count >= MAX_PAUSES_IN_A_ROW) {
            availability.set(id, `kept failing after every pause (${state.lastErrorCode ?? 'unknown error'})`);
          } else {
            if (isNew) onNotice?.(`${id} is ${leftOut!.detail}. Waiting ${Math.max(1, Math.ceil(remaining / 1000))} s.`);
            waitMs = Math.max(waitMs, remaining + PAUSE_SLACK_MS);
          }
        } else if (state?.circuitState === 'open_quota' || state?.circuitState === 'open_auth') {
          availability.set(id, `${leftOut!.code} earlier in this benchmark`);
        } else if (leftOut) {
          // Only a fresh check can tell whether a CLI that did not respond is back.
          if (probe) return `${id} is ${leftOut.detail}`;
          probe = true;
          waitMs = Math.max(waitMs, PROBE_POLL_MS);
        } else if (state?.circuitState === 'half_open' && this.trying.has(id)) {
          waitMs = Math.max(waitMs, PROBE_POLL_MS);
        }
      }
      const skip = reasonToSkip();
      if (skip) return skip;
      if (waitMs === 0) {
        const first = providers.filter((id) => health.find((h) => h.provider === id)?.circuitState === 'half_open');
        for (const id of first) this.trying.add(id);
        return () => first.forEach((id) => this.trying.delete(id));
      }
      await sleep(waitMs, undefined, { signal }).catch(() => {});
    }
  }

  noteSuccess(provider: ProviderId): void {
    this.pauses.delete(provider);
  }
}
