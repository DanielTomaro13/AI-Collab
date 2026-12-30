import { LIBRARY_LIMITS, type LibraryEntry, type LibraryItem, type LibraryKind, type Wish } from '../../shared/library.js';
import type { AccessOverview } from '../../shared/access.js';
import { sayProblem } from '../../shared/library-words.js';
import { isBuiltIn, type ProviderId } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import { tooFewAgents, workflowProblem, type Cast, type Who, type WorkflowStep } from '../../shared/workflows.js';
import { joinNames } from './format.js';
import { shorten } from './saved-teams.js';

export const KIND_NAMES: Record<LibraryKind, string> = {
  role: 'Role',
  skill: 'Skill',
  workflow: 'Workflow',
  schedule: 'Scheduled task',
};

/** From this many on, the list can be searched. */
export const SEARCH_FROM = 25;

export const isMine = ({ from, changed }: LibraryEntry): boolean => from === 'own' || changed;

export interface LibrarySection {
  title: string;
  /** When all of them are of one kind. */
  kind?: LibraryKind;
  /** What the hint says that all of them wish for. */
  wish?: Wish;
  hint?: string;
  entries: LibraryEntry[];
}

/** The list in its order. Every thing stands in it once. */
export function sectionsOf(entries: readonly LibraryEntry[]): LibrarySection[] {
  const ours = entries.filter((entry) => !isMine(entry));
  const others = ours.filter(({ item }) => item.group !== 'code');
  const ofKind = (...kinds: LibraryKind[]) =>
    others.filter(({ item }) => kinds.includes(item.kind)).sort((a, b) => a.item.title.localeCompare(b.item.title));
  const order: LibraryKind[] = ['role', 'skill', 'workflow', 'schedule'];
  return [
    { title: 'Mine', entries: entries.filter(isMine) },
    { title: 'For one message', entries: ofKind('skill', 'workflow') },
    {
      title: 'Roles: they stay on in a conversation',
      kind: 'role' as const,
      hint: 'Other apps call these agents.',
      entries: ofKind('role'),
    },
    { title: 'Scheduled tasks: they come by themselves', kind: 'schedule' as const, entries: ofKind('schedule') },
    {
      title: 'For code projects',
      wish: 'folder' as const,
      hint: 'They work best with a project folder.',
      entries: ours
        .filter(({ item }) => item.group === 'code')
        .sort((a, b) => order.indexOf(a.item.kind) - order.indexOf(b.item.kind)),
    },
  ].filter((section) => section.entries.length > 0);
}

/** What the owner looks for can stand in the name or in the sentence below it. */
export function searchEntries(entries: readonly LibraryEntry[], query: string): LibraryEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(({ item }) => {
    const text = `${item.title} ${item.card} ${KIND_NAMES[item.kind]}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export function wishName(wish: Wish): string {
  if (wish === 'web') return 'web search';
  if (wish === 'folder') return 'a project folder';
  const service = wish.slice('connection:'.length);
  return `the connection ${service.charAt(0).toUpperCase()}${service.slice(1)}`;
}

/** `Needs web search`, `Works better with a project folder`, or nothing. */
export function describeWishes({ needs, helps }: Pick<LibraryItem, 'needs' | 'helps'>): string {
  if (needs.length > 0) return `Needs ${joinNames(needs.map(wishName))}`;
  return helps.length > 0 ? `Works better with ${joinNames(helps.map(wishName))}` : '';
}

/** `Web search.`, or what helps when nothing has to be there. */
export function describeNeeds({ kind, needs, helps, ask, minAgents = 1 }: LibraryItem): string {
  const all = [...(minAgents > 1 ? [`${minAgents} agents`] : []), ...needs.map(wishName)];
  if (all.length > 0) return `${capital(joinNames(all))}.`;
  if (helps.length > 0) return `Nothing. It works better with ${joinNames(helps.map(wishName))}.`;
  if (kind === 'schedule') return 'Nothing.';
  return /^paste\b/i.test(ask) ? 'Nothing. Paste a text and go.' : 'Nothing. Just write.';
}

const capital = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

/** Amounts are always told like this. */
export const likeQuestions = (count: number): string => `like ${count} question${count === 1 ? '' : 's'}`;

/** How many answers a workflow takes when `ready` agents can answer. */
export function countQuestions(steps: readonly WorkflowStep[], ready: number): number {
  return steps.reduce((sum, { agents }) => sum + (agents === 'all' ? Math.max(ready, 3) : agents), 0);
}

/** What a workflow takes, also while nobody is there to do it. */
export const describeAmount = (steps: readonly WorkflowStep[], { seats }: Cast): string =>
  likeQuestions(seats.length || countQuestions(steps, 0));

/** Who would do which step now, as a sentence, or why nobody can. `problem`: what is known about that already. */
export function describeWho(item: LibraryItem, cast: Cast, ready: readonly ProviderId[], problem?: string | null): string {
  const { kind, steps, prefer } = item;
  if (steps) return problem ?? tooFewAgents(item, ready) ?? `${capital(describeCast(steps, cast))}.`;
  const best = prefer.length > 0 ? ` Best with ${joinNames(prefer.map((id) => agentName(id)), 'or')}.` : '';
  return `${kind === 'schedule' ? 'Whoever has room.' : 'Whoever answers here.'}${best}`;
}

/** Who does a step, by name and each once. */
function namesFor(step: number, { seats }: Cast): string {
  const agents = seats.filter((seat) => seat.step === step).map(({ agent }) => agentName(agent));
  return joinNames([...new Set(agents)]);
}

const agentsOf = ({ seats }: Cast): ProviderId[] => [...new Set(seats.map(({ agent }) => agent))];

/** `Collect: Claude and Grok · Pick: ChatGPT`, from who does which step now. */
export function describeCast(steps: readonly WorkflowStep[], cast: Cast): string {
  const [first, ...others] = agentsOf(cast);
  if (!first) return '';
  if (others.length === 0 && cast.seats.length > 1) {
    const all = 'does every step, each time fresh';
    // Others that were linked may be ready too, and only for the owner to choose.
    return isBuiltIn(first) ? `only ${agentName(first)} is ready, so it ${all}` : `${agentName(first)} ${all}`;
  }
  return steps.map(({ title }, i) => `${title}: ${namesFor(i + 1, cast)}`).join(' · ');
}

/** `Claude → Grok and ChatGPT → Claude · like 4 questions`, in the order of the steps. */
export function describeWay(steps: readonly WorkflowStep[], cast: Cast): string {
  const way = steps.map((_, i) => namesFor(i + 1, cast)).filter(Boolean).join(' → ');
  return [way, describeAmount(steps, cast)].filter(Boolean).join(' · ');
}

/** The small line of a row: what it is, how much it uses, and what it wishes for, unless it stands above the list. */
export function describeRow(
  { item }: LibraryEntry,
  ready: readonly ProviderId[],
  above: Pick<LibrarySection, 'kind' | 'wish'> = {},
): string {
  const { kind, steps, needs, helps, minAgents = 1 } = item;
  return [
    kind === above.kind ? '' : KIND_NAMES[kind],
    steps ? likeQuestions(countQuestions(steps, ready.length)) : '',
    minAgents > Math.max(ready.length, 1) ? `Needs ${minAgents} agents` : '',
    describeWishes({ needs, helps: helps.filter((wish) => wish !== above.wish) }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Whether a wish can come true at all: some agent may search the web, or there is a folder. */
export function canHave(wish: Wish, access: AccessOverview | null): boolean {
  if (!access) return false;
  if (wish === 'web') return access.agents.some(({ limit, supported }) => limit.web && supported.web);
  return wish === 'folder' && access.projects.some(({ available }) => available);
}

// ---------------------------------------------------------------------------
// Making something
// ---------------------------------------------------------------------------

export const emptyItem = (kind: LibraryKind, id: string): LibraryItem => ({
  kind,
  id,
  title: '',
  card: '',
  description: '',
  ask: '',
  example: '',
  sample: '',
  needs: [],
  helps: [],
  prefer: [],
  text: '',
  ...(kind === 'workflow' ? { steps: [emptyStep(1)] } : {}),
});

export const emptyStep = (number: number): WorkflowStep => ({
  title: stepName({ title: '' }, number),
  agents: 1,
  who: number > 1 ? { not: [number - 1] } : 'any',
  reads: number > 1 ? [number - 1] : 'conversation',
  text: '',
});

/** Without this step. What pointed to it points to what is left. */
export function removeStep(steps: readonly WorkflowStep[], number: number): WorkflowStep[] {
  const move = (list: readonly number[]) => list.filter((n) => n !== number).map((n) => (n > number ? n - 1 : n));
  const moveWho = (who: Who): Who => {
    if (typeof who === 'string') return who;
    if ('same' in who) return who.same === number ? 'any' : { same: move([who.same])[0]! };
    const not = move(who.not);
    return not.length > 0 ? { not } : 'any';
  };
  return steps
    .filter((_, i) => i !== number - 1)
    .map((step) => {
      const reads = step.reads === 'conversation' ? [] : move(step.reads);
      return { ...step, who: moveWho(step.who), reads: reads.length > 0 ? reads : 'conversation' };
    });
}

/** What the owner does not have to fill in comes from what they wrote. */
export function completeItem(item: LibraryItem): LibraryItem {
  const words = item.text || item.steps?.[0]?.text || '';
  const card = item.card.trim() || shorten(words, LIBRARY_LIMITS.line);
  // The editor does not show how many agents ours needs. One is enough once nobody works side by side.
  const needsOne = item.steps?.every(({ agents }) => agents === 1);
  return {
    ...item,
    title: item.title.trim(),
    card,
    description: item.description || card,
    ask: item.ask.trim() || 'Ask anything…',
    ...(item.steps ? { steps: item.steps.map((step, i) => ({ ...step, title: stepName(step, i + 1) })) } : {}),
    ...(needsOne ? { minAgents: undefined } : {}),
  };
}

export const stepName = ({ title }: { title: string }, number: number): string => title.trim() || `Step ${number}`;

/** Why it cannot be saved like this, or null. The server says the same. `maxText` counts for its own words. */
export function itemProblem(item: LibraryItem, maxText: number = LIBRARY_LIMITS.own): string | null {
  if (!item.title.trim()) return 'Give it a name.';
  if (item.steps?.some((step) => !step.text.trim())) return 'Say for each step what happens in it.';
  if (!item.steps && !item.text.trim()) return 'Say in a line or two what it should do.';
  if (item.text.length > maxText) return sayTooLong(item.text, maxText);
  const long = item.steps?.find(({ text }) => text.length > LIBRARY_LIMITS.step);
  if (long) return `${stepName(long, item.steps!.indexOf(long) + 1)}: ${sayTooLong(long.text, LIBRARY_LIMITS.step)}`;
  return item.steps ? workflowProblem(item.steps) : null;
}

/** With how long it is, because nobody counts letters. */
const sayTooLong = (text: string, max: number): string =>
  `${sayProblem('too_long', { max })} It has ${text.length.toLocaleString('en-US')}.`;
