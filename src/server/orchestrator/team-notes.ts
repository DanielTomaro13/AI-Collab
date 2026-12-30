import { z } from 'zod';
import { openQuestions } from '../../shared/plan-answers.js';
import { ProviderIdSchema, type PlanDecision, type ProviderId, type TeamPlan } from '../../shared/types.js';
import { agentName } from '../../shared/wording.js';
import type { TeamQuestion } from '../../shared/workload.js';
import { truncateHeadTail } from './context-budget.js';
import type { TeamSection } from './teamwork.js';
import {
  findLooseObjects,
  findTrailerBlocks,
  normalizeTrailer,
  removeSpans,
  type AgentAliases,
  type LooseObject,
} from './trailer-json.js';

/** What the members of a team tell and ask each other, and what the lead asks the user. */

export { formatPlanAnswers } from '../../shared/plan-answers.js';

export const TEAM_NOTES_TAG = 'ai-collab-notes';
/** Every question may cost a call, so a run has only a few: one for each agent of the largest team. */
export const MAX_TEAM_QUESTIONS = 4;
const MAX_ANSWER_CHARS = 1500;

/** How a specialist may end its section. */
export const TeamNotesSchema = z.object({
  decisions: z.array(z.string().min(1).max(300)).max(5).default([]),
  assumptions: z.array(z.string().min(1).max(300)).max(5).default([]),
  question: z.object({ to: ProviderIdSchema, question: z.string().min(1).max(600) }).optional(),
});
export type TeamNotes = z.infer<typeof TeamNotesSchema>;

function isEmpty(notes: TeamNotes): boolean {
  return notes.decisions.length + notes.assumptions.length === 0 && !notes.question;
}

/**
 * Notes whose tag was forgotten. All their fields are optional, so they have to be the last thing in
 * the section, with at least two of the fields and no others. Other JSON is part of the work.
 */
function notesWithoutTag(text: string, aliases?: AgentAliases, writer?: ProviderId): LooseObject | null {
  if (!/[}`~]\s*$/.test(text)) return null;
  const last = findLooseObjects(text).at(-1);
  if (!last || last.end < text.trimEnd().length) return null;
  const fields = Object.keys(last.value);
  if (fields.length < 2 || !fields.every((field) => Object.hasOwn(TeamNotesSchema.shape, field))) return null;
  // Only lists that are right as they stand. Anything else can be the work itself, which must stay whole.
  const { question, ...lists } = last.value;
  if (!TeamNotesSchema.safeParse(lists).success) return null;
  // Agents name each other as people do. A question that cannot be read stays where the others see it.
  const asked = question && typeof question === 'object' ? (question as { question?: unknown }).question : question;
  const isAsked = typeof asked === 'string' ? asked.trim() !== '' : asked != null;
  return !isAsked || readNotes(last, aliases, writer)?.question ? last : null;
}

const readNotes = (block: { value: Record<string, unknown> }, aliases?: AgentAliases, writer?: ProviderId): TeamNotes | null =>
  normalizeTrailer(block.value, TeamNotesSchema, { deriveMissing: true, aliases, writer });

/** Takes the notes of `writer` off the end of a section. `aliases`: what the linked AIs of the run are called. */
export function extractTeamNotes(
  text: string,
  aliases?: AgentAliases,
  writer?: ProviderId,
): { cleanText: string; notes: TeamNotes | null } {
  const blocks = findTrailerBlocks(text);
  const cleanText = removeSpans(text, blocks);
  for (const block of blocks.filter((b) => b.tag === TEAM_NOTES_TAG).reverse()) {
    const notes = block.value && readNotes({ value: block.value }, aliases, writer);
    if (notes) return { cleanText, notes: isEmpty(notes) ? null : notes };
  }
  const untagged = notesWithoutTag(cleanText, aliases, writer);
  const notes = untagged && readNotes(untagged, aliases, writer);
  if (untagged && notes) return { cleanText: removeSpans(cleanText, [untagged]), notes: isEmpty(notes) ? null : notes };
  return { cleanText, notes: null };
}

export function parseTeamNotes(json: string | null): TeamNotes | null {
  try {
    return TeamNotesSchema.parse(JSON.parse(json ?? 'null'));
  } catch {
    return null;
  }
}

/** Sets in every line but the first, so that no line of an entry passes for the entry of somebody else. */
const indented = (text: string) => text.replace(/\r\n?|[\n\v\f\u0085\u2028\u2029]/g, '\n  ');

export type AskedQuestion = Pick<TeamQuestion, 'from' | 'to' | 'question'>;

/** The questions that sections end with and that one of `able` can answer, in plan order. */
export function collectQuestions(
  sections: readonly TeamSection[],
  able: readonly ProviderId[],
): AskedQuestion[] {
  return sections
    .flatMap(({ item, notes }) => (notes?.question ? [{ from: item.owner, ...notes.question }] : []))
    .filter(({ from, to }) => to !== from && able.includes(to))
    .slice(0, MAX_TEAM_QUESTIONS);
}

function sectionBehind(
  question: AskedQuestion,
  sections: readonly TeamSection[],
): TeamSection | undefined {
  return sections.find(
    ({ item, notes }) =>
      item.owner === question.from &&
      notes?.question?.to === question.to &&
      notes.question.question === question.question,
  );
}

/** The questions put to one agent, each with an id that its answer starts with. */
export function listQuestions(
  questions: readonly AskedQuestion[],
  sections: readonly TeamSection[],
): string {
  return questions
    .map((q, i) => {
      const item = sectionBehind(q, sections)?.item;
      const about = item ? `, about ${item.subtaskId} "${item.title}"` : '';
      return `q${i + 1} (${agentName(q.from)}${about}): ${indented(q.question)}`;
    })
    .join('\n');
}

/**
 * Splits a reply by the ids its answers start with. A reply that carries no id answers every
 * question; one that carries some leaves the others without an answer.
 */
export function splitAnswers(text: string, count: number): Array<string | null> {
  const marks = [...text.matchAll(/^[ \t>*#_-]*q(\d)[ \t*_]*[:.)][ \t*_]*/gim)].filter(
    (m) => Number(m[1]) >= 1 && Number(m[1]) <= count,
  );
  return Array.from({ length: count }, (_, i) => {
    const at = marks.findIndex((m) => Number(m[1]) === i + 1);
    const mark = marks[at];
    if (!mark) return (count > 1 && marks.length > 0 ? '' : text.trim()) || null;
    return text.slice(mark.index + mark[0].length, marks[at + 1]?.index).trim() || null;
  });
}

/** What the authors decided, assumed, asked and answered, for everyone who works with their sections. */
export function formatTeamNotes(
  sections: readonly TeamSection[],
  questions: readonly TeamQuestion[],
): string {
  const list = (title: string, entries: readonly string[]) =>
    entries.length > 0 ? [`${title}:\n${entries.map((entry) => `- ${indented(entry)}`).join('\n')}`] : [];
  const blocks = sections.flatMap(({ item, notes }) => {
    const lines = [...list('Decided', notes?.decisions ?? []), ...list('Assumed', notes?.assumptions ?? [])];
    const heading = `${item.subtaskId} "${item.title}" (${agentName(item.owner)})`;
    return lines.length > 0 ? [[heading, ...lines].join('\n')] : [];
  });
  const isPut = (section: TeamSection) => questions.some((q) => sectionBehind(q, sections) === section);
  const open = sections.flatMap((section) =>
    section.notes?.question && !isPut(section)
      ? [{ from: section.item.owner, ...section.notes.question, answer: null }]
      : [],
  );
  const exchange = [...questions, ...open].map((q) => {
    const answer = q.answer ? truncateHeadTail(q.answer, MAX_ANSWER_CHARS) : '(no answer)';
    return (
      `${agentName(q.from)} asked ${agentName(q.to)}: ${indented(q.question)}\n` +
      `${agentName(q.to)}: ${indented(answer)}`
    );
  });
  return [...blocks, ...exchange].join('\n\n');
}

// =============================================================================
// The lead's questions to the user
// =============================================================================

/** Gives every question an id of its own, because answers name questions by id. */
export function withTidyQuestions(plan: TeamPlan): TeamPlan {
  const { questions = [], ...rest } = plan;
  if (questions.length === 0) return rest;
  const isUnique = new Set(questions.map((q) => q.id)).size === questions.length;
  return isUnique ? plan : { ...rest, questions: questions.map((q, i) => ({ ...q, id: `q${i + 1}` })) };
}

export function unknownQuestionId(plan: TeamPlan, decision: PlanDecision): string | undefined {
  return Object.keys(decision.answers ?? {}).find((id) => !plan.questions?.some((q) => q.id === id));
}

/** Leaves only the questions that the team has to settle by itself. */
export function withoutAnswered(plan: TeamPlan, decision: PlanDecision): TeamPlan {
  return withTidyQuestions({
    ...plan,
    questions: openQuestions(plan, decision),
  });
}
