import os from 'node:os';
import type { ProviderHealth, ProviderId, QualityTier } from '../src/shared/types.js';
import type { BenchClient } from './client.js';
import { Conversation, InfraError, NotTestedError } from './conversation.js';
import type { PlannedItem } from './plan.js';
import type { Entry, JudgedAnswer, SuiteId } from './types.js';

/**
 * `invalid`: a reply arrived but held no answer in the requested form.
 * `infra`: quota, login, timeout or a crash, so the model was never judged.
 * `skipped`: nothing was tested, for example because a provider is not ready.
 */
export type ItemOutcome = 'pass' | 'fail' | 'invalid' | 'infra' | 'skipped';

export interface ItemResult {
  taskId: string;
  suite: SuiteId;
  group: string;
  title: string;
  level: number | null;
  category: string | null;
  repeat: number;
  entry: string;
  /** The entry, plus the agent when each reply is judged on its own. */
  row: string;
  outcome: ItemOutcome;
  detail: string;
  errorCode: string | null;
  prompt: string;
  expected: string | null;
  given: string | null;
  finalText: string | null;
  /** Mode and agents the app really used. */
  resolvedMode: string | null;
  agentsUsed: ProviderId[];
  models: string[];
  degraded: boolean;
  latencyMs: number | null;
  modelMessages: number;
  routerCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  /** Price reported or worked out by the CLI. A subscription is not charged this amount. */
  estimatedCostUsd: number | null;
  svg?: string;
  svgFile?: string;
}

/** These do not fix themselves within a run, so later items for the provider are skipped. */
const PROVIDER_DOWN_CODES = new Set([
  'CLI_NOT_FOUND',
  'CLI_AUTH_EXPIRED',
  'CLI_SUBSCRIPTION_CAP',
  'API_KEY_MISSING',
  'API_AUTH_INVALID',
  'API_QUOTA_EXCEEDED',
  'BUDGET_EXCEEDED',
]);

/** Maps each requested provider to null when it can be used, or to the reason why not. */
export function readAvailability(
  requested: readonly ProviderId[],
  health: readonly ProviderHealth[],
): Map<ProviderId, string | null> {
  return new Map(
    requested.map((id) => {
      const h = health.find((entry) => entry.provider === id);
      if (!h) return [id, 'not known to this server'];
      if (!h.enabled) return [id, 'turned off'];
      if (!h.ready) return [id, withoutHomeDir(h.detail ?? h.lastErrorCode ?? 'not ready')];
      if (h.authStatus === 'missing' || h.authStatus === 'expired') return [id, `login ${h.authStatus}`];
      return [id, null];
    }),
  );
}

export interface RunOptions {
  client: BenchClient;
  plan: readonly PlannedItem[];
  availability: Map<ProviderId, string | null>;
  quality: QualityTier;
  concurrency: number;
  timeoutMs: number;
  signal: AbortSignal;
  onResults?: (results: ItemResult[], done: number, total: number) => void;
}

function withoutHomeDir(text: string): string {
  return text.replaceAll(os.homedir(), '~');
}

export async function runPlan(opts: RunOptions): Promise<ItemResult[]> {
  const { client, plan, availability, signal } = opts;
  const team = [...availability].filter(([, reason]) => reason === null).map(([id]) => id);
  const results: ItemResult[][] = [];
  let next = 0;
  let done = 0;

  const reasonToSkip = ({ task, entry }: PlannedItem): string | null => {
    if (signal.aborted) return 'The benchmark was stopped';
    const required = entry.provider ? [entry.provider] : team;
    // A team that lost a member part-way is a different team, so its remaining items are not comparable.
    for (const id of [...required, ...(task.needs ?? [])]) {
      const reason = availability.has(id) ? availability.get(id) : 'not selected';
      if (reason) return `${id} is not available: ${reason}`;
    }
    const isTeamMode = entry.mode !== 'single' && entry.mode !== 'auto';
    if ((isTeamMode || task.needsTeam) && team.length < 2) return 'Needs at least two providers that are ready';
    return team.length === 0 ? 'No provider is ready' : null;
  };

  const runItem = async (item: PlannedItem): Promise<ItemResult[]> => {
    const { task, entry } = item;
    const base = (entryRow: string): ItemResult => ({
      taskId: task.id,
      suite: task.suite,
      group: task.group,
      title: task.title,
      level: task.level ?? null,
      category: task.category ?? null,
      repeat: task.repeat,
      entry: entry.id,
      row: entryRow,
      outcome: 'skipped',
      detail: '',
      errorCode: null,
      prompt: task.prompt,
      expected: null,
      given: null,
      finalText: null,
      resolvedMode: null,
      agentsUsed: [],
      models: [],
      degraded: false,
      latencyMs: null,
      modelMessages: 0,
      routerCalls: 0,
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      estimatedCostUsd: null,
    });
    const rows = entry.mode === 'parallel' ? team.map((id) => `parallel/${id}`) : [entry.id];
    const forAll = (fields: Partial<ItemResult>): ItemResult[] =>
      (rows.length > 0 ? rows : [entry.id]).map((row) => ({ ...base(row), ...fields }));

    const skip = reasonToSkip(item);
    if (skip) return forAll({ detail: skip });

    const conversation = new Conversation({
      client,
      entry,
      agents: entry.provider ? [entry.provider] : team,
      quality: opts.quality,
      timeoutMs: opts.timeoutMs,
      signal,
    });
    let judged: JudgedAnswer[] = [];
    let problem: Partial<ItemResult> | null = null;
    try {
      judged = await task.run(conversation);
    } catch (err) {
      if (err instanceof NotTestedError) problem = { outcome: 'skipped', detail: err.message };
      else if (err instanceof InfraError) {
        problem = { outcome: 'infra', detail: withoutHomeDir(err.message), errorCode: err.code };
      } else {
        problem = { outcome: 'infra', detail: err instanceof Error ? err.message : String(err), errorCode: 'BENCH_ERROR' };
      }
    }

    for (const message of conversation.messages) {
      if (message.agentId && message.errorCode && PROVIDER_DOWN_CODES.has(message.errorCode)) {
        availability.set(message.agentId, `${message.errorCode} earlier in this benchmark`);
      }
    }

    const { messages, runs, usage } = conversation;
    const last = runs.at(-1);
    const used = {
      resolvedMode: last?.mode ?? null,
      agentsUsed: [...new Set(messages.flatMap((m) => (m.agentId ? [m.agentId] : [])))],
      models: [...new Set(messages.flatMap((m) => (m.modelId ? [m.modelId] : [])))],
      degraded: runs.some((run) => run.status === 'completed_degraded'),
    };

    if (entry.mode === 'parallel') {
      return team.map((agent) => {
        const own = messages.filter((m) => m.agentId === agent);
        const answer = judged.find((j) => j.agent === agent);
        const failed = own.find((m) => m.status !== 'completed' || m.content.trim().length === 0);
        const total = (pick: (m: (typeof own)[number]) => number | null): number | null => {
          const values = own.map(pick).filter((v): v is number => v !== null);
          return values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
        };
        return {
          ...base(`parallel/${agent}`),
          ...used,
          agentsUsed: [agent],
          models: [...new Set(own.flatMap((m) => (m.modelId ? [m.modelId] : [])))],
          latencyMs: total((m) => m.latencyMs),
          modelMessages: own.length,
          inputTokens: total((m) => m.inputTokens),
          outputTokens: total((m) => m.outputTokens),
          cachedTokens: total((m) => m.cachedTokens),
          estimatedCostUsd: total((m) => m.estimatedCostUsd),
          ...(answer
            ? fromJudged([answer])
            : (problem ?? {
                outcome: 'infra' as const,
                errorCode: failed?.errorCode ?? 'EMPTY_REPLY',
                detail: withoutHomeDir(failed?.errorDetail ?? 'This agent gave no usable reply.'),
              })),
        };
      });
    }
    return [{ ...base(entry.id), ...used, ...usage, ...(problem ?? fromJudged(judged)) }];
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const item = plan[index];
      if (!item) return;
      results[index] = await runItem(item);
      done += 1;
      opts.onResults?.(results.flat(), done, plan.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  return results.flat();
}

/** Several answers under one row (Auto showing replies side by side) pass only together. */
function fromJudged(judged: readonly JudgedAnswer[]): Partial<ItemResult> {
  const worst =
    judged.find((j) => j.outcome === 'fail') ?? judged.find((j) => j.outcome === 'invalid') ?? judged[0];
  if (!worst) return { outcome: 'infra', errorCode: 'NO_FINAL_ANSWER', detail: 'The run produced no answer.' };
  return {
    outcome: worst.outcome,
    detail: worst.detail,
    given: worst.given,
    expected: worst.expected ?? null,
    finalText: judged.length === 1 ? worst.text : judged.map((j) => `[${j.agent}]\n${j.text}`).join('\n\n'),
    ...(worst.svg !== undefined ? { svg: worst.svg } : {}),
  };
}

export function parseEntries(modes: readonly string[], providers: readonly ProviderId[]): Entry[] {
  const entries = modes.flatMap((mode): Entry[] => {
    if (mode === 'single') return providers.map((provider) => ({ id: `single:${provider}`, mode: 'single', provider }));
    if (mode.startsWith('single:')) {
      const provider = providers.find((id) => id === mode.slice('single:'.length));
      if (!provider) throw new Error(`${mode} names a provider that is not in --providers (${providers.join(', ')}).`);
      return [{ id: mode, mode: 'single', provider }];
    }
    if (mode === 'auto' || mode === 'parallel' || mode === 'council' || mode === 'collaborate') return [{ id: mode, mode }];
    throw new Error(`Unknown mode "${mode}". Use single:<provider>, auto, parallel, council or collaborate.`);
  });
  return [...new Map(entries.map((entry) => [entry.id, entry])).values()];
}
