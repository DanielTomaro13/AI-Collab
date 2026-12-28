import type { PlanDecision, TeamPlan } from './types.js';

const answerTo = (id: string, { answers }: Partial<PlanDecision>) =>
  Object.hasOwn(answers ?? {}, id) ? answers![id]! : '';

/** The user's answers and note as one text in the user's own words, or an empty one. */
export function formatPlanAnswers(
  plan: Pick<TeamPlan, 'questions'>,
  decision: Partial<PlanDecision>,
): string {
  const answers = (plan.questions ?? []).flatMap((q) => {
    const answer = answerTo(q.id, decision);
    // The question comes from a model, so it stays on one line and cannot end its quotes.
    const question = q.question.replace(/[\s\p{Cc}]+/gu, ' ').trim().replace(/["\u201c-\u201f]/g, "'");
    return answer ? [`- You asked: "${question}"\n  My answer: ${answer}`] : [];
  });
  return [
    ...(answers.length > 0 ? [`Answers to the team's questions:\n${answers.join('\n')}`] : []),
    ...(decision.note ? [decision.note] : []),
  ].join('\n\n');
}

/** The questions of a plan that have no answer yet. */
export function openQuestions(
  plan: Pick<TeamPlan, 'questions'>,
  decision: Partial<PlanDecision>,
): NonNullable<TeamPlan['questions']> {
  return (plan.questions ?? []).filter((q) => !answerTo(q.id, decision).trim());
}
