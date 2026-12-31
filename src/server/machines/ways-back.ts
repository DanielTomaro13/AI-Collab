import type { BackTo, MachineAnswer, Moment, Moments, UndoBack } from '../../shared/machines.js';
import { AppError } from '../../shared/errors.js';
import { shortened } from './one-line.js';
import type { Project } from './project/types.js';
import { EMPTY, type NotKept, type StateRows } from './states.js';
import type { AnswerPlace, MachineStore } from './store.js';

/** What the screens say about going back in a workspace: where a tap leads, and what it takes back. Nothing here changes anything. */

export interface WaysBackDeps {
  store: MachineStore;
  states: StateRows;
  project: Pick<Project, 'after'> | null;
}

/** So much of a question names a moment. */
const TITLE_CHARS = 80;
const WHY_NOT: ReadonlySet<string> = new Set<NotKept>(['no_room', 'too_large', 'failed']);

/** Null: there is no way back to before this answer any more. */
function wayTo({ states, project }: WaysBackDeps, { machineId, messageId, isRelay }: AnswerPlace): { state: string; to: BackTo } | null {
  try {
    const { state, at } = states.target(machineId, { to: messageId });
    const threadId = states.now(machineId)!.threadId;
    const mark = state === EMPTY ? null : states.get(state)!.project;
    return {
      state,
      to: {
        at, ...states.takes(machineId, state), ...(isRelay ? { isRelay: true } : {}),
        ...(threadId === null ? {} : project?.after(threadId, mark)),
      },
    };
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

/** Undefined: nobody went back, or how it was then is gone. */
function undoIn({ states }: WaysBackDeps, machineId: string): UndoBack | undefined {
  const now = states.now(machineId);
  if (!now || now.undo === null || now.wentBackAt === null) return undefined;
  if (now.undo !== EMPTY && states.get(now.undo) === null) return undefined;
  return { at: now.wentBackAt, answers: states.takes(machineId, now.undo).answers };
}

/** At an answer. Nothing where nothing was kept, and where it is already as it was then. */
export function backAt(deps: WaysBackDeps, messageId: string): Pick<MachineAnswer, 'back' | 'takenBackAt' | 'undo'> {
  const { store, states } = deps;
  const answer = store.placeOf(messageId);
  if (!answer) return {};
  const { machineId, runId, before, takenBackAt } = answer;
  const now = states.now(machineId);
  if (takenBackAt !== null) {
    const isNewest = now?.wentBackAt === takenBackAt && store.lastTakenBack(machineId, takenBackAt) === messageId;
    const undo = isNewest ? undoIn(deps, machineId) : undefined;
    return { takenBackAt, ...(undo ? { undo } : {}) };
  }
  if (before === null || (now && now.same === before)) return {};
  if (WHY_NOT.has(before)) return { back: { why: before as NotKept } };
  const way = wayTo(deps, answer);
  return { back: way ? { ...way.to, canTryAgain: store.canAskAgain(runId) } : { why: 'gone' } };
}

/** On the page of a workspace. Each moment stands there once, with the first question after which it was not like that any more. */
export function momentsOf(deps: WaysBackDeps, machineId: string): Moments {
  const { store, states } = deps;
  const now = states.now(machineId);
  const kept = new Set([EMPTY, ...states.list(machineId).map(({ id }) => id)]);
  const byState = new Map<string, Moment & { hadSteps: boolean }>();
  for (const answer of store.standing(machineId)) {
    const { before, runId, messageId, agent, hadSteps } = answer;
    if (before === null || before === now?.same || !kept.has(before)) continue;
    const known = byState.get(before);
    if (known && (known.hadSteps || !hadSteps)) continue;
    const way = wayTo(deps, answer);
    if (way) byState.set(before, { ...way.to, to: messageId, title: shortened(store.textOf(runId), TITLE_CHARS), agent, hadSteps });
  }
  const undo = undoIn(deps, machineId);
  return {
    list: [...byState.values()].map(({ hadSteps: _, ...moment }) => moment).sort((a, b) => b.at - a.at),
    ...(now?.wentBackAt == null ? {} : { wentBackAt: now.wentBackAt }), ...(undo ? { undo } : {}),
    bytes: states.bytes(machineId),
  };
}
