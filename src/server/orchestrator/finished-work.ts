import { AGREEMENT_HEADING, splitFinalAnswer } from '../../shared/final-answer.js';
import { PROVIDER_IDS, type CritiqueVerdict, type ProviderId } from '../../shared/types.js';
import { PROVIDER_DISPLAY_NAMES } from '../../shared/wording.js';

/** A text about the drafts that is shorter than this share of the shortest one does not hold the work. */
const SHORT_SHARE = 0.6;
const MIN_BLOCK_LINES = 5;

/** Words for the agents and their drafts. Finished work has no use for them. */
const TEAM_WORDS = [
  ...new Set([...PROVIDER_IDS, ...PROVIDER_IDS.map((id) => PROVIDER_DISPLAY_NAMES[id])]),
  'proposal_[A-Z]',
  'drafts',
  'critiques',
].map((word) => new RegExp(`\\b${word}\\b`, 'i'));

interface Draft {
  agentId: ProviderId;
  content: string;
}

/** Code, or a drawing. */
function hasBlock(text: string): boolean {
  if (/<svg\b[\s\S]*<\/svg\s*>/i.test(text)) return true;
  const fenced = text.matchAll(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1/gm);
  return [...fenced].some(([, , body = '']) => body.split('\n').length > MIN_BLOCK_LINES);
}

/**
 * Whether a final answer is about the drafts and leaves out the work they hold. It has to speak of
 * them, in words that neither the request nor a draft uses, and be too short or lack the code or
 * drawing that every draft has.
 */
export function isOnlyReview(text: string, drafts: readonly Draft[], request: string): boolean {
  const { work } = splitFinalAnswer(text);
  if (work === '') return true;
  if (drafts.length === 0) return false;
  const texts = drafts.map((draft) => draft.content.trim());
  const usual = [request, ...texts].join('\n');
  if (!TEAM_WORDS.some((word) => word.test(work) && !word.test(usual))) return false;
  return (
    work.length < SHORT_SHARE * Math.min(...texts.map((draft) => draft.length)) ||
    (texts.every(hasBlock) && !hasBlock(work))
  );
}

/** Borda points: with three names in a ranking the first gets 3 points, the last 1. */
export function scoreRankings(verdicts: ReadonlyArray<Pick<CritiqueVerdict, 'ranking'> | null>): Map<string, number> {
  const points = new Map<string, number>();
  for (const ranking of verdicts.map((verdict) => verdict?.ranking ?? [])) {
    ranking.forEach((name, i) => points.set(name, (points.get(name) ?? 0) + Math.max(1, ranking.length - i)));
  }
  return points;
}

/**
 * A final answer that always starts with the finished work. When the writer only wrote about the
 * drafts, the work of the answer before it goes first, or else the draft the agents rated best.
 */
export function withFinishedWork(
  text: string,
  from: {
    request: string;
    drafts: readonly Draft[];
    verdicts: ReadonlyArray<Pick<CritiqueVerdict, 'ranking'> | null>;
    previous?: string | null;
  },
): string {
  const { request, drafts, previous } = from;
  if (!isOnlyReview(text, drafts, request)) return text;
  const points = scoreRankings(from.verdicts);
  const [best] = [...drafts].sort((a, b) => (points.get(b.agentId) ?? 0) - (points.get(a.agentId) ?? 0));
  const earlier = previous && !isOnlyReview(previous, drafts, request) ? splitFinalAnswer(previous).work : null;
  const work = earlier ?? best?.content.trim();
  if (!work) return text;

  const source = earlier
    ? 'the work above is from the answer before it'
    : `the work above is the draft of ${PROVIDER_DISPLAY_NAMES[best!.agentId]}, as it was`;
  const { work: remarks, agreement } = splitFinalAnswer(text);
  return [
    work,
    `## ${AGREEMENT_HEADING}`,
    `This time the final answer only compared the drafts, so ${source}.`,
    remarks,
    agreement,
  ]
    .filter(Boolean)
    .join('\n\n');
}
