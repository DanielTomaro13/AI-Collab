import { PROVIDER_IDS, type ProviderId } from './types.js';

export const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  grok: 'Grok',
  codex: 'ChatGPT',
};

/** `Claude and Grok see it differently` */
export function describeDissent(ids: readonly ProviderId[] = []): string {
  const names = joinNames([...new Set(ids)].map((id) => PROVIDER_DISPLAY_NAMES[id]));
  return names ? `${names} ${names.includes(' ') ? 'see' : 'sees'} it differently` : 'Not everyone agrees';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `Claude, Grok or ChatGPT` */
export function joinNames(names: string[], word: 'and' | 'or' = 'and'): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${word} ${names[names.length - 1]}`;
}

export function nameAgents(ids: readonly ProviderId[], word: 'and' | 'or' = 'and'): string {
  return joinNames(PROVIDER_IDS.filter((id) => ids.includes(id)).map((id) => PROVIDER_DISPLAY_NAMES[id]), word);
}

/** The time of day, with the weekday or the date when it is not today. */
export function formatMoment(atMs: number, now = Date.now()): string {
  const at = new Date(atMs);
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  const day: Intl.DateTimeFormatOptions =
    atMs - now < 6 * DAY_MS ? { weekday: 'short' } : { month: 'short', day: 'numeric' };
  return `${at.toLocaleDateString(undefined, day)}, ${time}`;
}
