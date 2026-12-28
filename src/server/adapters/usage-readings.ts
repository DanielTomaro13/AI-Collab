import type { AdapterEvent, ProviderId } from '../../shared/types.js';
import type { UsageWindow } from '../../shared/usage.js';

/** Turns what the CLIs report about plan limits into `UsageWindow`s. No I/O in here. */

const DAY_MS = 24 * 60 * 60 * 1000;

/** What a CLI answered: current limits, or why there are none, in plain words. */
export type UsageAnswer = { windows: UsageWindow[] } | { note: string };

export type RateLimitEvent = Extract<AdapterEvent, { type: 'rate_limit' }>;

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function asRecords(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(asRecord).filter((item) => item !== null) : [];
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

function clampShare(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Accepts Unix seconds, milliseconds or an ISO date. Zero and earlier mean "no reset time". */
function readTimeMs(value: unknown): number | null {
  const parsed = typeof value === 'string' ? Date.parse(value) : asNumber(value);
  if (parsed === null || !Number.isFinite(parsed) || parsed <= 0) return null;
  return typeof value === 'number' && parsed < 1e12 ? Math.floor(parsed * 1000) : Math.floor(parsed);
}

/** Reads a CLI's JSON report, also when a notice is printed before or after it. */
export function parseJsonReport(text: string): Json | null {
  for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try {
      const parsed = asRecord(JSON.parse(candidate));
      if (parsed) return parsed;
    } catch {
      // Not JSON as it stands.
    }
  }
  return null;
}

// =============================================================================
// Names
// =============================================================================

const PERIOD_LABELS: ReadonlyArray<readonly [prefix: string, label: string]> = [
  ['five_hour', '5 hours'],
  ['one_day', 'Day'],
  ['seven_day', 'Week'],
  ['one_month', 'Month'],
  ['overage', 'Extra usage'],
];

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `seven_day_opus` becomes "Week, Opus". */
export function usageLabel(key: string): string {
  if (key === 'seven_day_overage_included') return 'Week, with extra usage';
  const words = (text: string) => sentenceCase(text.replace(/[_-]+/g, ' ').trim());
  for (const [prefix, label] of PERIOD_LABELS) {
    if (key === prefix) return label;
    if (key.startsWith(`${prefix}_`)) return `${label}, ${words(key.slice(prefix.length + 1))}`;
  }
  return words(key).slice(0, 60) || 'Limit';
}

function isPlanPeriod(key: string): boolean {
  return PERIOD_LABELS.some(([prefix]) => key === prefix || key.startsWith(`${prefix}_`));
}

/** How long a reading without a reset time still says something: no longer than its own period. */
function meaningfulForMs(key: string): number {
  if (key.startsWith('five_hour')) return 5 * 60 * 60 * 1000;
  return key.startsWith('one_day') ? DAY_MS : 7 * DAY_MS;
}

function periodForMinutes(minutes: number | null): { key: string; label: string } {
  if (minutes === null || minutes <= 0) return { key: 'plan', label: 'Plan' };
  const known: Record<number, string> = { 300: 'five_hour', 1440: 'one_day', 10080: 'seven_day', 43200: 'one_month' };
  const key = known[minutes];
  if (key) return { key, label: usageLabel(key) };
  const label =
    minutes % 1440 === 0
      ? `${minutes / 1440} days`
      : minutes >= 60
        ? `${Math.round(minutes / 60)} hours`
        : `${minutes} minutes`;
  return { key: `minutes_${minutes}`, label };
}

// =============================================================================
// Readings that arrive while an agent answers
// =============================================================================

/**
 * Every limit in Claude's `rate_limit_info`. The frame itself names only the limit the reply
 * counted toward; `unifiedWindows` holds the share used of each one.
 */
export function claudeRateLimitWindows(
  info: Json,
): Array<{ rateLimitType: string; utilization: number; resetsAtMs?: number }> {
  return Object.entries(asRecord(info.unifiedWindows) ?? {}).flatMap(([rateLimitType, raw]) => {
    const window = asRecord(raw);
    const utilization = asNumber(window?.utilization);
    if (utilization === null) return [];
    const resetsAtMs = readTimeMs(window?.resetsAt);
    return [{ rateLimitType, utilization, ...(resetsAtMs !== null ? { resetsAtMs } : {}) }];
  });
}

/**
 * The window a `rate_limit` event describes, or null when it says nothing about the plan.
 * An event without a share does not wipe out a stored share of the same window.
 */
export function windowFromRateLimit(
  event: RateLimitEvent,
  stored: readonly UsageWindow[],
  now: number,
): UsageWindow | null {
  const key = event.rateLimitType?.trim().slice(0, 60);
  if (!key) return null;
  if (!isPlanPeriod(key) && event.utilization === undefined) return null;

  const resetsAtMs = event.resetsAtMs ?? null;
  const share = event.utilization ?? (event.status === 'limited' ? 1 : null);
  if (share === null) {
    const known = stored.find((w) => w.key === key);
    if (known?.utilization != null && (resetsAtMs === null || known.resetsAtMs === resetsAtMs)) return null;
  }
  return {
    key,
    label: usageLabel(key),
    utilization: share === null ? null : clampShare(share),
    resetsAtMs,
    updatedAt: now,
  };
}

// =============================================================================
// Reports asked for on request
// =============================================================================

const AGY_PERIODS: ReadonlyArray<readonly [RegExp, string]> = [
  [/weekly|7d/i, 'seven_day'],
  [/5h|5-hour|five hour/i, 'five_hour'],
  [/daily|24h/i, 'one_day'],
  [/monthly/i, 'one_month'],
];

/**
 * `agy usage --json`: groups of models, each with its own limits. `models` are the ones this app
 * uses; limits that only cover other models are left out, because they do not affect it.
 */
export function parseAgyUsage(report: Json, models: readonly string[], now: number): UsageWindow[] {
  if (typeof report.status === 'string' && report.status !== 'SUCCESS') return [];
  const command = asRecord(report.command);
  const data = asRecord(command?.data) ?? asRecord(report.data) ?? report;
  const groups = asRecords(data.groups);

  const covers = (group: Json) => {
    const name = asText(group.name).toLowerCase();
    // "Gemini models" covers a family; "Gemini 4 Argon" covers that model only.
    if (!/\bmodels?\b/.test(name)) return models.some((m) => m.startsWith(name.replace(/[^a-z0-9.]+/g, '-')));
    const text = [name, ...asRecords(group.buckets).map((b) => asText(b.id).toLowerCase())].join(' ');
    return models.some((m) => text.includes(m.split('-')[0]!));
  };
  const relevant = groups.some(covers) ? groups.filter(covers) : groups;

  return relevant.flatMap((group) =>
    asRecords(group.buckets).flatMap((bucket) => {
      const remaining = asNumber(bucket.remaining_fraction ?? bucket.remainingFraction);
      if (remaining === null || bucket.disabled === true) return [];
      const id = asText(bucket.id);
      const name = asText(bucket.name);
      const period = AGY_PERIODS.find(([re]) => re.test(`${asText(bucket.window)} ${id} ${name}`))?.[1];
      const base = period ? usageLabel(period) : name || 'Limit';
      const groupName = asText(group.name).replace(/\s+models$/i, '');
      return [
        {
          key: id || `${groupName} ${base}`,
          label: relevant.length > 1 && groupName ? `${base}, ${groupName}` : base,
          utilization: clampShare(1 - remaining),
          resetsAtMs: readTimeMs(bucket.reset_time ?? bucket.resetTime),
          updatedAt: now,
        },
      ];
    }),
  );
}

/** `grok usage --json`: one limit for the current period. */
export function parseGrokUsage(report: Json, now: number): UsageWindow[] {
  const used = asNumber(report.usedPercent);
  if (report.status !== 'ok' || used === null || used < 0 || (report.partialFailure ?? null) !== null) return [];
  const period = asText(report.period).toLowerCase();
  const key = { daily: 'one_day', weekly: 'seven_day', monthly: 'one_month' }[period] ?? 'plan';
  return [
    {
      key,
      label: usageLabel(key),
      utilization: clampShare(used / 100),
      resetsAtMs: readTimeMs(report.resetsAt),
      updatedAt: now,
    },
  ];
}

/** Result of the Codex app-server's `account/rateLimits/read`. */
export function parseCodexRateLimits(result: Json, now: number): UsageWindow[] {
  const limits = asRecord(result.rateLimits);
  return [limits?.primary, limits?.secondary].flatMap((raw) => {
    const window = asRecord(raw);
    const used = asNumber(window?.usedPercent);
    if (!window || used === null) return [];
    return [
      {
        ...periodForMinutes(asNumber(window.windowDurationMins)),
        utilization: clampShare(used / 100),
        resetsAtMs: readTimeMs(window.resetsAt),
        updatedAt: now,
      },
    ];
  });
}

// =============================================================================
// Stored readings, seen from now
// =============================================================================

/**
 * What stored readings mean now. A limit whose reset time has passed counts as empty until a new
 * reading arrives. A reading without a reset time is trusted for a week, the longest a usual limit
 * runs, and one that has not come back for a month is dropped.
 */
export function currentWindows(stored: readonly UsageWindow[], now: number = Date.now()): UsageWindow[] {
  return stored.flatMap((window) => {
    if (window.resetsAtMs !== null && window.resetsAtMs > now) return [window];
    const age = now - window.updatedAt;
    if (window.resetsAtMs === null) return age > meaningfulForMs(window.key) ? [] : [window];
    return age > 30 * DAY_MS ? [] : [{ ...window, utilization: 0, resetsAtMs: null }];
  });
}

/** Where usage readings come from; `Repository` is one. */
export interface UsageReadings {
  listUsageWindows(provider: ProviderId): UsageWindow[];
}
