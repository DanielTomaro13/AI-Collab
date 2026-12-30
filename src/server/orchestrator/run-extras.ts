import { readExtras, type RunExtras } from '../../shared/run-extras.js';
import type { ProviderId, RunRecord } from '../../shared/types.js';

export * from '../../shared/run-extras.js';

/** What is stored with a run: nothing at all when nothing was chosen. */
export function storedExtras({ texts, ...rest }: RunExtras): RunExtras | undefined {
  const extras: RunExtras = { ...(texts?.length ? { texts } : {}), ...rest };
  return Object.keys(extras).length > 0 ? extras : undefined;
}

/**
 * For asking the question of a run once more: with the same words and under the same limits, but as a
 * question of its own. What is chosen in the conversation by now does not count. Another agent that
 * is asked instead gets the words of the first one. Somebody is there who asks for it, also where it
 * was a scheduled task.
 */
export function extrasToRepeat(run: RunRecord, agent?: ProviderId): RunExtras {
  const { partOf: _part, sameQuestionAs: _question, unattended: _alone, texts = [], ...same } = readExtras(run) ?? {};
  const [first] = run.selectedAgents;
  const handedOn = texts.filter(({ only }) => !only || only === first).map(({ only: _only, ...text }) => text);
  return { texts: agent ? handedOn : texts, ...same };
}

const isFinished = (run: RunRecord): boolean => run.status === 'completed' || run.status === 'completed_degraded';

/** 2 for the result of a workflow, 1 for a step on the way there. */
function rankOfPart(run: RunRecord): number {
  const { part, of } = readExtras(run)!.partOf!;
  return isFinished(run) ? (part === of ? 2 : 1) : 0;
}

/**
 * Of each workflow only its newest result, because later questions are about that. It stays while the
 * workflow is done again. Until there is one it is the newest part that is finished, and before that
 * the first, with the question.
 */
export function withoutEarlierParts(runs: readonly RunRecord[]): RunRecord[] {
  const kept = new Map<string, RunRecord>();
  const oldestFirst = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  for (const run of oldestFirst) {
    const workflow = readExtras(run)?.partOf?.workflow;
    if (!workflow) continue;
    const before = kept.get(workflow);
    const rank = rankOfPart(run);
    if (!before || (rank > 0 && rank >= rankOfPart(before))) kept.set(workflow, run);
  }
  return runs.filter((run) => {
    const workflow = readExtras(run)?.partOf?.workflow;
    return !workflow || kept.get(workflow) === run;
  });
}
