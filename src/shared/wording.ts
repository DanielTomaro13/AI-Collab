import { inOrder, isBuiltIn, type BuiltInId, type LinkedId, type ProviderId } from './types.js';

export const PROVIDER_DISPLAY_NAMES: Record<BuiltInId, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  grok: 'Grok',
  codex: 'ChatGPT',
};

/** What is known of linked AIs here, also of removed ones: the past stays readable under its name. */
const linkedNames = new Map<string, { name: string; short: string }>();

/** Adds and replaces, and never forgets one. */
export function setLinkedNames(all: Iterable<{ id: LinkedId; name: string; short: string }>): void {
  for (const { id, name, short } of all) linkedNames.set(id, { name, short });
}

/** What the owner reads. */
export const agentName = (id: ProviderId): string =>
  isBuiltIn(id) ? PROVIDER_DISPLAY_NAMES[id] : (linkedNames.get(id)?.name ?? 'An AI that is not linked here');

/** How an agent is called in a prompt: the four by their id, a linked AI by its short name and never by its id. */
export const promptName = (id: ProviderId): string => (isBuiltIn(id) ? id : (linkedNames.get(id)?.short ?? 'another-ai'));

/** `Claude and Grok see it differently` */
export function describeDissent(ids: readonly ProviderId[] = []): string {
  const names = joinNames([...new Set(ids)].map((id) => agentName(id)));
  return names ? `${names} ${names.includes(' ') ? 'see' : 'sees'} it differently` : 'Not everyone agrees';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `Claude, Grok or ChatGPT` */
export function joinNames(names: string[], word: 'and' | 'or' = 'and'): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${word} ${names[names.length - 1]}`;
}

export function nameAgents(ids: readonly ProviderId[], word: 'and' | 'or' = 'and'): string {
  return joinNames(inOrder(ids).map(agentName), word);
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
