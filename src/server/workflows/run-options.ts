import { withNote } from '../../shared/library.js';
import type { ResultRef, RunReads } from '../../shared/run-extras.js';
import type { Seat, WorkflowStep } from '../../shared/workflows.js';
import type { StartRunOptions } from '../orchestrator/engine.js';
import type { Answer } from './answers.js';
import type { StoredPlan, Try, Work } from './store.js';

interface SoFar {
  answers: readonly Answer[];
  /** Every run of this workflow, the oldest first. The question is stored with the first. */
  runIds: readonly string[];
}

/** One part as an ordinary run: whom it asks, what each of them is told, and what they read. */
export function runOptions({ threadId, id, plan }: Work, { part, seats }: Try, { answers, runIds }: SoFar): StartRunOptions {
  const { question, files, note, speed, ceiling, task, title, steps } = plan;
  const step = steps[seats[0]!.step - 1]!;
  const [first] = runIds;
  return {
    threadId,
    content: question,
    ...(!first && files?.attachments.length ? { attachments: files.attachments } : {}),
    ...(!first && files?.notices.length ? { attachmentNotices: files.notices } : {}),
    mode: 'parallel',
    routing: 'manual',
    selectedAgents: seats.map(({ agent }) => agent),
    ...(speed ? { quality: speed } : {}),
    extras: {
      texts: seats.map((seat) => {
        const { title: name, text } = steps[seat.step - 1]!;
        const words = [withNote(text, note), ...sayMissing(plan, step, answers)].join('\n\n');
        return { kind: 'step', name, short: name, text: words, only: seat.agent };
      }),
      reads: readsOf(plan, step, answers),
      ...(first ? { sameQuestionAs: first, notesFrom: [...runIds] } : {}),
      ceiling,
      ...(task ? { unattended: true } : {}),
      partOf: {
        workflow: id,
        part,
        of: plan.parts.length,
        title,
        ...(task ? { task: { id: task.id, dueAt: task.dueAt, ...(task.zone ? { zone: task.zone } : {}) } } : {}),
      },
    },
  };
}

function readsOf({ steps, seats, task }: StoredPlan, { reads, who }: WorkflowStep, answers: readonly Answer[]): RunReads {
  if (reads === 'conversation') {
    return { conversation: !task, results: task?.before ?? [], ...(task?.more?.length ? { more: task.more } : {}) };
  }
  // Whoever goes on with a text of its own needs all of it.
  const goesOnWith = typeof who === 'object' && 'same' in who ? who.same : null;
  const results = answers
    .filter(({ step }) => reads.includes(step))
    .map((answer): ResultRef => ({
      runId: answer.runId,
      agentId: answer.agent,
      title: titleOf(steps, seats, answer),
      ...(answer.step === goesOnWith ? { whole: true } : {}),
    }));
  // “Same rules, one day later” says nothing to whoever checks it without what stood before.
  return { conversation: !task, results };
}

/** Several texts of one step are told apart by a number. */
function titleOf(steps: readonly WorkflowStep[], seats: readonly Seat[], { step, place }: Seat): string {
  const { title } = steps[step - 1]!;
  return seats.filter((seat) => seat.step === step).length > 1 ? `${title} ${place + 1}` : title;
}

function sayMissing({ steps, seats }: StoredPlan, { reads }: WorkflowStep, answers: readonly Answer[]): string[] {
  if (reads === 'conversation') return [];
  const missing = reads.flatMap((step) => {
    const count = (of: readonly Seat[]) => of.filter((seat) => seat.step === step).length;
    const [there, asked] = [count(answers), count(seats)];
    return there < asked ? [`"${steps[step - 1]!.title}": ${there} of ${asked}`] : [];
  });
  if (missing.length === 0) return [];
  return [
    `Not everybody who was asked before you has answered. This is what there is: ${missing.join(', ')}. ` +
      'Work with these, and tell the user when it matters for the result.',
  ];
}
