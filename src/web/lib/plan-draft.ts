import { useMemo, useSyncExternalStore } from 'react';
import { formatPlanAnswers } from '../../shared/plan-answers.js';
import type { ProviderId, TeamPlan } from '../../shared/types.js';
import { readPlanChanges, writePlanChanges } from './drafts.js';

/** What the owner has done to a waiting plan so far. It stays on this device until the team has it. */
export interface PlanDraft {
  /** Kept with the answers, so that they can still be read when the plan has changed. */
  questions: NonNullable<TeamPlan['questions']>;
  answers: Record<string, string>;
  note: string;
  owners: Record<string, ProviderId>;
  removed: string[];
}

export const NO_PLAN_DRAFT: PlanDraft = { questions: [], answers: {}, note: '', owners: {}, removed: [] };

const isEmpty = ({ answers, note, owners, removed }: PlanDraft) =>
  !note.trim() &&
  removed.length + Object.keys(owners).length === 0 &&
  !Object.values(answers).some((answer) => answer.trim());

function parse(stored: string | null): PlanDraft {
  if (!stored) return NO_PLAN_DRAFT;
  try {
    return { ...NO_PLAN_DRAFT, ...(JSON.parse(stored) as Partial<PlanDraft>) };
  } catch {
    return NO_PLAN_DRAFT;
  }
}

const onTheirWay = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export const readPlanDraft = (runId: string): PlanDraft => parse(readPlanChanges(runId));

export function writePlanDraft(runId: string, draft: PlanDraft): void {
  writePlanChanges(runId, isEmpty(draft) ? null : JSON.stringify(draft));
  changed();
}

/** Forgets the draft once `send` says that the team has it. */
export async function sendPlanDraft(runId: string, send: () => Promise<boolean>): Promise<void> {
  onTheirWay.add(runId);
  try {
    if (await send()) writePlanDraft(runId, NO_PLAN_DRAFT);
  } finally {
    onTheirWay.delete(runId);
    changed();
  }
}

/** What the owner typed as one text for the agents, or an empty one. */
export function typedAtPlan(draft: PlanDraft): string {
  const given = Object.entries(draft.answers).map(([id, answer]) => [id, answer.trim()] as const);
  return formatPlanAnswers(draft, { answers: Object.fromEntries(given), note: draft.note.trim() });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** What was typed at a plan, unless it is on its way to the team. */
export function useUnsentDraft(runId: string): PlanDraft {
  const value = useSyncExternalStore(subscribe, () =>
    onTheirWay.has(runId) ? null : readPlanChanges(runId),
  );
  return useMemo(() => parse(value), [value]);
}
