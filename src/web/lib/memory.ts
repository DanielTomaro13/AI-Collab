import {
  MEMORY_LIMITS,
  addressedTo,
  charsFor,
  countThings,
  fullest,
  tidyLine,
  type MemoryLine,
} from '../../shared/memory.js';
import { inOrder, type MessageRecord, type ProviderHealth, type ProviderId } from '../../shared/types.js';
import { agentName, joinNames } from '../../shared/wording.js';
import { formatDay, isSetUp, listAvailableAgents } from './format.js';
import { companiesAmong, mentionsHere } from './linked.js';

/** From here on the length of a line stands below the field. */
const COUNT_FROM = 150;
/** From this share on the page says how full the memory is. */
const FULL_FROM = 0.8;

export const forWhom = (agent: ProviderId | null): string => (agent ? `Only ${agentName(agent)}` : 'For all AIs');

/** First what all of them know, then what only one knows, in their usual order. */
export function groupLines(lines: readonly MemoryLine[]): { agent: ProviderId | null; lines: MemoryLine[] }[] {
  const agents = inOrder(lines.flatMap(({ agent }) => agent ?? []));
  return [null, ...agents]
    .map((agent) => ({ agent, lines: lines.filter((line) => line.agent === agent) }))
    .filter((group) => group.lines.length > 0);
}

/** Whose memory gets full, or null while there is plenty of room. `agent`: only this one matters. */
export function fillOf(
  lines: readonly MemoryLine[],
  agent?: ProviderId,
): { agent: ProviderId | null; chars: number; words: string } | null {
  const most = agent ? { agent, chars: charsFor(lines, agent) } : fullest(lines);
  if (most.chars < MEMORY_LIMITS.perAi * FULL_FROM) return null;
  const n = (value: number) => value.toLocaleString('en');
  const whose = most.agent ? ` for ${agentName(most.agent)}` : '';
  return { ...most, words: `${n(most.chars)} of ${n(MEMORY_LIMITS.perAi)} characters${whose}` };
}

/** How long a line has become, once that begins to matter. */
export function countOf(text: string): { words: string; isTooLong: boolean } | null {
  const { length } = tidyLine(text);
  if (length < COUNT_FROM) return null;
  return { words: `${length.toLocaleString('en')} of ${MEMORY_LIMITS.line} characters`, isTooLong: length > MEMORY_LIMITS.line };
}

/** When a line was written down, and where it comes from. `title`: the conversation, which can be opened. */
export function originOf(line: Pick<MemoryLine, 'createdAt' | 'cameFrom' | 'threadId' | 'threadTitle'>): { words: string; title: string | null } {
  const day = formatDay(line.createdAt);
  if (line.cameFrom === 'written') return { words: `${day}, written by you`, title: null };
  if (!line.threadId) return { words: `${day}, from a conversation you deleted`, title: null };
  return { words: `${day}, from`, title: line.threadTitle || 'a conversation' };
}

/** Whom a line can be for: all of them, or one that is set up. `now` stays in the list also when it is not there any more. */
export function choicesFor(providers: ProviderHealth[], now: ProviderId | null): (ProviderId | null)[] {
  const there = listAvailableAgents(providers);
  return [null, ...there, ...(now && !there.includes(now) ? [now] : [])];
}

/**
 * What is remembered of a message to begin with. Only the owner's own words are filled in, and only when they are short
 * enough. Everything else stands above an empty field, because an AI or a shortcut may have written it.
 */
export function startFrom(
  message: Pick<MessageRecord, 'content' | 'typed'>,
  providers: ProviderHealth[],
): { text: string; agent: ProviderId | null; quote: string | null } {
  const words = tidyLine(message.content);
  if (!message.typed || words.length > MEMORY_LIMITS.line) return { text: '', agent: null, quote: message.content.trim() || null };
  return { text: words, agent: addressedTo(words, listAvailableAgents(providers), mentionsHere(providers)), quote: null };
}

/** Who else hears of it, below the choice for whom it is. */
export function sayWhoGetsIt(agent: ProviderId | null, providers: ProviderHealth[]): string | null {
  if (agent) return `Only ${agentName(agent)} is told. What it writes, the others can read.`;
  const companies = companiesAmong(listAvailableAgents(providers), providers).map(agentName);
  if (companies.length === 0) return null;
  return `${joinNames(companies)} ${companies.length === 1 ? 'gets' : 'get'} it too.`;
}

export const sayNoes = (count: number): string => `You said no to ${countThings(count)}.`;

/** What a second tap on "Forget everything" is asked with. */
export function askToForget(lines: number, waiting: number, providers: ProviderHealth[]): { question: string; stays: string } {
  const isThere = isSetUp(providers.find(({ provider }) => provider === 'antigravity'));
  return {
    question: lines === 1 ? 'Forget the one thing that is remembered?' : `Forget all ${countThings(lines)}?`,
    stays: [
      ...(waiting > 0 ? ['What waits for your answer goes too.'] : []),
      ...(isThere
        ? [
            'Backups you made still have them.',
            "So does Antigravity's own record on your Mac, and what was said in conversations stays there.",
          ]
        : ['Backups you made still have them, and what was said in conversations stays there.']),
    ].join(' '),
  };
}

/** Lines that did not fit into the room of a linked AI. */
export function sayLeftOut(count: number, agent: ProviderId): string | null {
  if (count === 0) return null;
  return `${count === 1 ? '1 line is' : `${count.toLocaleString('en')} lines are`} left out, because ${agentName(agent)} can only take in a little at once.`;
}
