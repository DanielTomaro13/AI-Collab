import { HIGH_USAGE, type ProviderUsage, type UsageOverview, type UsageWindow } from '../../shared/usage.js';
import type { ProviderId } from '../../shared/types.js';

/** A reading from before the limit started again says nothing about now. */
export function isOutdated(window: UsageWindow, now = Date.now()): boolean {
  return window.resetsAtMs !== null && window.resetsAtMs <= now;
}

export function isHigh(window: UsageWindow, now = Date.now()): boolean {
  return window.utilization !== null && window.utilization > HIGH_USAGE && !isOutdated(window, now);
}

export function toPercent(utilization: number): number {
  return Math.round(Math.min(1, Math.max(0, utilization)) * 100);
}

/** The fullest limit of an agent, when it is above the warning line. */
export function highestWarning(
  usage: UsageOverview | null,
  provider: ProviderId,
  now = Date.now(),
): UsageWindow | null {
  const windows = usage?.providers.find((p) => p.provider === provider)?.windows ?? [];
  return windows
    .filter((w) => isHigh(w, now))
    .reduce<UsageWindow | null>(
      (top, w) => (!top || (w.utilization ?? 0) > (top.utilization ?? 0) ? w : top),
      null,
    );
}

/** `15:40`, `tomorrow 15:40` or `Mon 4 Jan, 15:40` in the phone's own format. */
export function formatReset(resetsAtMs: number, now = Date.now()): string {
  const at = new Date(resetsAtMs);
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = (ms: number) => new Date(ms).toDateString();
  if (day(resetsAtMs) === day(now)) return time;
  if (day(resetsAtMs) === day(now + 24 * 60 * 60 * 1000)) return `tomorrow ${time}`;
  const date = at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${date}, ${time}`;
}

export function mergeUsageWindows(
  usage: UsageOverview | null,
  provider: ProviderId,
  windows: UsageWindow[],
): UsageOverview | null {
  if (!usage) return usage;
  const merge = (entry: ProviderUsage): ProviderUsage => {
    const byKey = new Map(entry.windows.map((w) => [w.key, w]));
    for (const w of windows) byKey.set(w.key, w);
    return { ...entry, windows: [...byKey.values()], ...(windows.length > 0 ? { note: undefined } : {}) };
  };
  return {
    providers: usage.providers.map((entry) => (entry.provider === provider ? merge(entry) : entry)),
  };
}
