import { inOrder, isAgentId, isBuiltIn, type BuiltInId, type LinkedId, type ProviderId } from './types.js';

export const PROVIDER_DISPLAY_NAMES: Record<BuiltInId, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  grok: 'Grok',
  codex: 'ChatGPT',
};

/** How a linked AI is called and looks. A run keeps only its names. */
export interface LinkedName {
  id: LinkedId;
  name: string;
  short: string;
  letters?: string;
  colour?: 1 | 2 | 3;
}

/** What is known of linked AIs here, also of removed ones: the past stays readable under its name. */
const linkedNames = new Map<string, LinkedName>();

/** Adds and replaces, and never forgets one. */
export function setLinkedNames(all: Iterable<LinkedName>): void {
  for (const { id, name, short, letters, colour } of all) {
    const known = linkedNames.get(id);
    linkedNames.set(id, { id, name, short, letters: letters ?? known?.letters, colour: colour ?? known?.colour });
  }
}

/** The letters and the colour on the mark of a linked AI. */
export function linkedLook(id: LinkedId): { letters: string; colour: 1 | 2 | 3 } {
  const { letters = '?', colour = 1 } = linkedNames.get(id) ?? {};
  return { letters, colour };
}

/** Whether anything is known of it. An id from another computer means nothing here. */
export const hasName = (id: ProviderId): boolean => isBuiltIn(id) || linkedNames.has(id);

/** What the owner reads. */
export const agentName = (id: ProviderId): string =>
  isBuiltIn(id) ? PROVIDER_DISPLAY_NAMES[id] : (linkedNames.get(id)?.name ?? 'An AI that is not linked here');

/**
 * How an agent is called in a prompt: the four by their id, a linked AI by its short name and never by its id. Any other
 * word that a model wrote in place of a name stays as it is.
 */
export const promptName = (id: string): string =>
  !isAgentId(id) || isBuiltIn(id) ? id : (linkedNames.get(id)?.short ?? 'another-ai');

/** `Claude and Grok see it differently` */
export function describeDissent(ids: readonly ProviderId[] = []): string {
  const agents = [...new Set(ids)];
  if (agents.length === 0) return 'Not everyone agrees';
  return `${joinNames(agents.map(agentName))} ${agents.length > 1 ? 'see' : 'sees'} it differently`;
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
