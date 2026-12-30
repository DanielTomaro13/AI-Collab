import type { Seat, WorkflowView, WorkflowViewSeat, WorkflowViewStep } from '../../shared/workflows.js';
import type { Repository } from '../db/repo.js';
import { answersOf, isSameSeat, whyNoAnswer, type Answer } from './answers.js';
import type { Try, Work } from './store.js';

interface Known {
  repo: Repository;
  work: Work;
  /** Those that count. */
  tries: readonly Try[];
  oldTries: readonly Try[];
  runIds: readonly string[];
}

/** What the screens show of a workflow. */
export function viewWorkflow(known: Known): WorkflowView {
  const { work, runIds } = known;
  const { plan, state, part, problem } = work;
  const { next: nextAgent = null, ...facts } = problem ?? {};
  const answers = answersOf(known.repo, known.tries);
  const isLast = ({ step }: Answer) => step === plan.steps.length;
  const earlier = known.oldTries
    .flatMap((one) => answersOf(known.repo, [one]).filter(isLast))
    .map(({ agent, runId }) => ({ agent, runId }));
  return {
    id: work.id,
    title: plan.title,
    state,
    part,
    problem: problem && { ...facts, code: problem.code },
    steps: plan.steps.map((_, i) => viewStep(known, i + 1, answers)),
    runIds: [...runIds],
    resultRunId: answers.findLast(isLast)?.runId ?? null,
    ...(earlier.length > 0 ? { earlier: earlier.reverse() } : {}),
    nextAgent,
    ...(runIds.length === 0 && !plan.task ? { question: { text: plan.question, askedAt: work.createdAt } } : {}),
  };
}

function viewStep(known: Known, step: number, answers: readonly Answer[]): WorkflowViewStep {
  const { plan } = known.work;
  const seats = plan.seats.filter((seat) => seat.step === step);
  const parts = plan.parts.flatMap((part, i) => (part.some((seat) => plan.seats[seat]!.step === step) ? [i + 1] : []));
  const shortened = known.tries.filter((one) => one.seats.some((seat) => seat.step === step)).at(-1)?.shortened ?? [];
  return {
    title: plan.steps[step - 1]!.title,
    state: stateOf(known.work, parts, answers.some((answer) => answer.step === step)),
    part: parts[0] ?? 1,
    seats: seats.map((seat) => viewSeat(known, seat, answers)),
    ...(shortened.length > 0 ? { shortened } : {}),
  };
}

function stateOf({ state, part }: Work, parts: readonly number[], isAnswered: boolean): WorkflowViewStep['state'] {
  if (state === 'working' && parts.includes(part)) return 'now';
  if (isAnswered) return 'done';
  return parts.every((one) => one > part) ? 'next' : 'failed';
}

function viewSeat({ repo, tries }: Known, seat: Seat, answers: readonly Answer[]): WorkflowViewSeat {
  const newest = tries.findLast((one) => one.seats.some((other) => isSameSeat(other, seat)));
  const answer = answers.find((one) => isSameSeat(one, seat));
  const agent = answer?.agent ?? newest?.seats.find((other) => isSameSeat(other, seat))?.agent ?? seat.agent;
  const isOver = newest?.state === 'done' || newest?.state === 'failed';
  const problem = newest && isOver && !answer ? whyNoAnswer(repo, newest, agent) : null;
  return {
    agent,
    runId: answer?.runId ?? newest?.runId ?? null,
    ...(agent !== seat.agent ? { insteadOf: seat.agent } : {}),
    ...(problem ? { problem } : {}),
  };
}
