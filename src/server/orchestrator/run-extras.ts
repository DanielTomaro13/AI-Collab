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
 * is asked instead gets the words of the first one.
 */
export function extrasToRepeat(run: RunRecord, agent?: ProviderId): RunExtras {
  const { partOf: _part, sameQuestionAs: _question, texts = [], ...same } = readExtras(run) ?? {};
  const [first] = run.selectedAgents;
  const handedOn = texts.filter(({ only }) => !only || only === first).map(({ only: _only, ...text }) => text);
  return { texts: agent ? handedOn : texts, ...same };
}

const isFinished = (run: RunRecord): boolean => run.status === 'completed' || run.status === 'completed_degraded';

/**
 * Of each workflow only the newest part that is finished, because later questions are about its
 * result. While none is finished the first part stays, and with it the question.
 */
export function withoutEarlierParts(runs: readonly RunRecord[]): RunRecord[] {
  const kept = new Map<string, RunRecord>();
  const oldestFirst = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  for (const run of oldestFirst) {
    const workflow = readExtras(run)?.partOf?.workflow;
    if (workflow && (isFinished(run) || !kept.has(workflow))) kept.set(workflow, run);
  }
  return runs.filter((run) => {
    const workflow = readExtras(run)?.partOf?.workflow;
    return !workflow || kept.get(workflow) === run;
  });
}
