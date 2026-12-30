import { doesTasks, linkedOnes } from '../../shared/linked.js';
import type { LinkedId } from '../../shared/types.js';
import type { WorkflowStep } from '../../shared/workflows.js';
import type { LinkedAi } from '../linked/types.js';
import { viewOf } from '../linked/view.js';

/** The linked AIs that have a step of their own. */
export const namedIn = (steps: readonly WorkflowStep[] = []): LinkedId[] =>
  linkedOnes(steps.flatMap(({ who }) => (typeof who === 'string' && who !== 'any' ? [who] : [])));

/** An own computer, at an address that means the same computer everywhere. Only such a one works while nobody looks. */
export const worksAlone = (ai: LinkedAi | null): boolean => ai !== null && doesTasks(viewOf(ai, { state: 'ready' }, [], 0));
