import { AGREEMENT_HEADING, splitFinalAnswer } from '../../shared/final-answer.js';
import { linkedOnes } from '../../shared/linked.js';
import { PROVIDER_IDS, type CritiqueVerdict, type ProviderId } from '../../shared/types.js';
import { agentName, promptName } from '../../shared/wording.js';

/** A text about the drafts that is shorter than this share of the shortest one does not hold the work. */
const SHORT_SHARE = 0.6;
const MIN_BLOCK_LINES = 5;

const AGENT_NAMES = [...new Set([...PROVIDER_IDS, ...PROVIDER_IDS.map((id) => agentName(id))])];
/** Words for the agents and their drafts. Finished work has no use for them. */
const teamWords = (names: readonly string[]): string[] => [...names, 'proposal_[A-Z]', 'drafts', 'critiques'];

/** Whoever asks about the agents or their drafts wants to read about them. */
const asksAboutAgents = (request: string, names: readonly string[]): boolean =>
  new RegExp(
    `\\b(?:${names.join('|')}|whose|(?:which|who|any|one|none) of you|your (?:drafts?|versions?|answers?|opinions?|views?))\\b`,
    'i',
  ).test(request);

/** The names of a linked AI that wrote a draft. One that ends with a sign is found by its short name. */
function namesOf(drafts: readonly Draft[]): string[] {
  const all = linkedOnes(drafts.map(({ agentId }) => agentId)).flatMap((id) => [promptName(id), agentName(id)]);
  return all.filter((name) => /\w$/.test(name)).map((name) => name.replace(/[.+()]/g, '\\$&'));
}

const DRAWING = /<svg\b[\s\S]*<\/svg\s*>/i;

interface Draft {
  agentId: ProviderId;
  content: string;
}

export interface AnswerMaterial {
  request: string;
  drafts: readonly Draft[];
  verdicts: ReadonlyArray<Pick<CritiqueVerdict, 'ranking'> | null>;
  /** The final answer before this one. */
  previous?: string | null;
}

/** Code, or a drawing. */
function hasBlock(text: string): boolean {
  if (DRAWING.test(text)) return true;
  const fenced = text.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1/gm);
  return [...fenced].some(([, , body = '']) => body.split('\n').length > MIN_BLOCK_LINES);
}

/** `Use the **Grok SVG**`, `Take the name that Claude suggests`, but not `Use a kettle, as Claude says`. */
function sendsToDraft(text: string, words: readonly string[]): boolean {
  const gap = '[\\s*_`"]+';
  const verbs = 'use|take|adopt|pick|choose|submit|ship|publish|go with|build on|start (?:from|with)';
  const the = `the${gap}(?:[\\w-]+${gap}){0,2}?(?:(?:that|which|from|of|by)${gap})?`;
  return new RegExp(`\\b(?:${verbs})${gap}(?:${the})?(?:${words.join('|')})\\b`, 'i').test(text);
}

/**
 * Whether a final answer is about the drafts and leaves out the work they hold. It has to speak of
 * them in words that neither the request nor a draft uses. That alone is no proof, because a short
 * answer may name an agent too, and a draft in its place could be one that was refuted. So it also
 * has to lack the drawing or code that every draft has, or send the user to a draft.
 */
export function isOnlyReview(text: string, drafts: readonly Draft[], request: string): boolean {
  const { work } = splitFinalAnswer(text);
  if (work === '') return true;
  const names = [...AGENT_NAMES, ...namesOf(drafts)];
  if (drafts.length === 0 || asksAboutAgents(request, names)) return false;
  const texts = drafts.map((draft) => draft.content.trim());
  const usual = [request, ...texts].join('\n');
  const words = teamWords(names).filter((word) => !new RegExp(`\\b${word}\\b`, 'i').test(usual));
  if (!new RegExp(`\\b(?:${words.join('|') || '(?!)'})\\b`, 'i').test(work)) return false;

  if (texts.every((draft) => DRAWING.test(draft)) && !DRAWING.test(work)) return true;
  const lacksBlock = texts.every(hasBlock) && !hasBlock(work);
  // A question can be answered without the code that explains it.
  if (lacksBlock && !request.includes('?')) return true;
  const isShort = work.length < SHORT_SHARE * Math.min(...texts.map((draft) => draft.length));
  return (lacksBlock || isShort) && sendsToDraft(work, words);
}

/** Borda points: with three names in a ranking the first gets 3 points, the last 1. */
export function scoreRankings(verdicts: ReadonlyArray<Pick<CritiqueVerdict, 'ranking'> | null>): Map<string, number> {
  const points = new Map<string, number>();
  for (const ranking of verdicts.map((verdict) => verdict?.ranking ?? [])) {
    ranking.forEach((name, i) => points.set(name, (points.get(name) ?? 0) + Math.max(1, ranking.length - i)));
  }
  return points;
}

/** What a final answer builds on: the work of the one before it, or else the draft the agents rated best. */
export function pickStartingPoint({ request, drafts, verdicts, previous }: AnswerMaterial): Draft | 'previous' | null {
  if (previous && !isOnlyReview(previous, drafts, request)) return 'previous';
  const points = scoreRankings(verdicts);
  return [...drafts].sort((a, b) => (points.get(b.agentId) ?? 0) - (points.get(a.agentId) ?? 0))[0] ?? null;
}

/**
 * A final answer that always starts with the finished work. When the writer only wrote about the
 * drafts, what it should have built on goes first.
 */
export function withFinishedWork(text: string, from: AnswerMaterial): string {
  if (!isOnlyReview(text, from.drafts, from.request)) return text;
  const start = pickStartingPoint(from);
  if (!start) return text;

  const [work, source] =
    start === 'previous'
      ? [splitFinalAnswer(from.previous!).work, 'the work above is from the answer before it']
      : [start.content.trim(), `the work above is the draft of ${agentName(start.agentId)}, as it was`];
  const { work: remarks, agreement } = splitFinalAnswer(text);
  return [
    work,
    `## ${AGREEMENT_HEADING}`,
    `This time the final answer only compared the drafts, so ${source}. The remarks below may correct it.`,
    remarks,
    agreement,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const CONTRIBUTIONS = /^ {0,3}(?:#{1,6}\s+)?[*_]{0,3}What each agent contributed\b/im;

/**
 * The final answer of a team, whose prompt asks for the work and then for who did what. A small writer can leave out
 * the first of the two, and then the parts stand in for it.
 */
export function withPartsFirst(text: string, parts: string): string {
  const before = text.slice(0, Math.max(0, text.search(CONTRIBUTIONS)));
  // A title by itself is no work.
  const hasWork = !CONTRIBUTIONS.test(text) || before.replace(/^\s*(?:#.*|\*\*[^*]*\*\*:?)\s*$/gm, '').trim() !== '';
  if (hasWork || !parts) return text;
  return [parts, 'This time the final answer only said who did what, so the parts above are as each one wrote them.', text.trim()].join('\n\n');
}
