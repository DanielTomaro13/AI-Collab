import { findTerms, type SearchHit } from '../../shared/search.js';
import type { ThreadSummary } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { formatDay } from './format.js';

/** The message that somebody opened from the search. A new object asks to show it again. */
export interface FoundMessage {
  threadId: string;
  messageId: string;
  terms: string[];
}

const startOfDay = (time: number, daysBefore = 0): number => {
  const day = new Date(time);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - daysBefore).getTime();
};

/** The heading in the list that a conversation belongs under. */
export function describeAge(
  { pinned, updatedAt }: Pick<ThreadSummary, 'pinned' | 'updatedAt'>,
  now = Date.now(),
): string {
  if (pinned) return 'Pinned';
  if (updatedAt >= startOfDay(now)) return 'Today';
  if (updatedAt >= startOfDay(now, 1)) return 'Yesterday';
  return updatedAt >= startOfDay(now, 7) ? 'Last 7 days' : 'Earlier';
}

/** The clock time of today, or the date. */
export function formatWhen(time: number, now = Date.now()): string {
  if (time < startOfDay(now)) return formatDay(time, now);
  return new Date(time).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

const KIND_WORDS: Partial<Record<SearchHit['kind'], string>> = {
  synthesis: 'Final answer',
  team_converge: 'Team answer',
  team_plan: 'Plan',
  team_review: 'Check',
  critique: 'Check',
  team_answer: 'Answer to a teammate',
};

/** Who wrote a message, and what it was. */
export function describeWriter({
  role,
  kind,
  agentId,
  stepRoleLabel,
  team,
}: Pick<SearchHit, 'role' | 'kind' | 'agentId' | 'stepRoleLabel' | 'team'>): string {
  if (role === 'user') return kind === 'interjection' ? 'Your note' : team ? `You · ${team}` : 'You';
  const name = agentId ? agentName(agentId) : 'Agent';
  const what = KIND_WORDS[kind] ?? stepRoleLabel;
  return what ? `${name} · ${what}` : name;
}

const MARK = 'found-words';

/** Marks the words in a text that is on the page, and returns where the first of them stands. */
export function markWords(within: Element, terms: readonly string[]): Range | null {
  const ranges: Range[] = [];
  const texts = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const text = texts.currentNode as Text;
    // A closed fold has no place on the page to go to.
    if (text.parentElement?.checkVisibility?.() === false) continue;
    for (const [start, end] of findTerms(text.data, terms)) {
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, end);
      ranges.push(range);
    }
  }
  // Older browsers cannot mark words this way. The message is still shown at the right place.
  if ('highlights' in CSS) CSS.highlights.set(MARK, new Highlight(...ranges));
  return ranges[0] ?? null;
}

export function unmarkWords(): void {
  if ('highlights' in CSS) CSS.highlights.delete(MARK);
}
