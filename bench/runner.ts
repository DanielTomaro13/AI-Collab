import os from 'node:os';
import { ERROR_CODES } from '../src/shared/errors.js';
import type { MessageRecord, ProviderHealth, ProviderId, QualityTier } from '../src/shared/types.js';
import type { BenchClient } from './client.js';
import { Conversation, InfraError, NotTestedError } from './conversation.js';
import { ProviderGate } from './gate.js';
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

export type Availability = Map<ProviderId, string | null>;

const readyProviders = (availability: Availability): ProviderId[] =>
  [...availability].filter(([, reason]) => reason === null).map(([id]) => id);

const NEEDS_TWO = 'Needs at least two providers that are ready';

function requiredProviders({ task, entry }: PlannedItem, team: readonly ProviderId[]): ProviderId[] {
  return [...new Set([...(entry.provider ? [entry.provider] : team), ...(task.needs ?? [])])];
}

/** Why an item cannot be run with these providers, or null when it can. */
function whyNotRunnable(item: PlannedItem, team: readonly ProviderId[], availability: Availability): string | null {
  const { task, entry } = item;
  // A team that lost a member part-way is a different team, so its remaining items are not comparable.
  for (const id of requiredProviders(item, team)) {
    const reason = availability.has(id) ? availability.get(id) : 'not selected';
    if (reason) return `${id} is not available: ${reason}`;
  }
  const isTeamMode = entry.mode !== 'single' && entry.mode !== 'auto';
  if ((isTeamMode || task.needsTeam) && team.length < 2) return NEEDS_TWO;
  return team.length === 0 ? 'No provider is ready' : null;
}

/** Splits a plan into the items that can run with these providers and those that lack a second one. */
export function runnableItems(plan: readonly PlannedItem[], availability: Availability): { items: PlannedItem[]; needTwo: number } {
  const team = readyProviders(availability);
  const reasons = plan.map((item) => whyNotRunnable(item, team, availability));
  return { items: plan.filter((_, i) => reasons[i] === null), needTwo: reasons.filter((r) => r === NEEDS_TWO).length };
}

export interface RunOptions {
  client: BenchClient;
  plan: readonly PlannedItem[];
  availability: Availability;
  quality: QualityTier;
  concurrency: number;
  timeoutMs: number;
  signal: AbortSignal;
  onResults?: (results: ItemResult[], done: number, total: number) => void;
  onNotice?: (text: string) => void;
}

export function withoutHomeDir(text: string): string {
  return text.replaceAll(os.homedir(), '~');
}

export const MAX_ATTEMPTS = 3;

/** The app paused the provider between the check and the run, so no model was asked. */
export function refusedUnasked(errorCode: string | null | undefined, messages: readonly MessageRecord[]): boolean {
  return (
    errorCode === ERROR_CODES.PROVIDER_UNAVAILABLE &&
    messages.every((m) => m.role === 'user' || m.errorCode === ERROR_CODES.PROVIDER_UNAVAILABLE)
  );
}

/** Leaves a provider out from now on when its messages say that it will not come back during this run. */
export function noteProviders(messages: readonly MessageRecord[], availability: Availability, gate: ProviderGate): void {
  for (const message of messages) {
    if (message.agentId && message.errorCode && PROVIDER_DOWN_CODES.has(message.errorCode)) {
      availability.set(message.agentId, `${message.errorCode} earlier in this benchmark`);
    }
    if (message.agentId && message.status === 'completed') gate.noteSuccess(message.agentId);
  }
}

export async function runPlan(opts: RunOptions): Promise<ItemResult[]> {
  const { client, plan, availability, signal } = opts;
  const team = readyProviders(availability);
  const gate = new ProviderGate({ client, availability, signal, onNotice: opts.onNotice });
  const results: ItemResult[][] = [];
  let endedBecause: string | null = null;
  let next = 0;
  let done = 0;

  const reasonToSkip = (item: PlannedItem): string | null => {
    if (signal.aborted) return 'The benchmark was stopped';
    return endedBecause ?? whyNotRunnable(item, team, availability);
  };

  const runItem = async (item: PlannedItem, attempt = 1): Promise<ItemResult[]> => {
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

    const leave = reasonToSkip(item) ?? (await gate.enter(requiredProviders(item, team), () => reasonToSkip(item)));
    if (typeof leave === 'string') return forAll({ detail: leave });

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
        if (err.endsBenchmark) endedBecause = `The app refuses further runs: ${err.message}`;
      } else {
        problem = { outcome: 'infra', detail: err instanceof Error ? err.message : String(err), errorCode: 'BENCH_ERROR' };
      }
    } finally {
      leave();
    }
    if (attempt < MAX_ATTEMPTS && refusedUnasked(problem?.errorCode, conversation.messages)) return runItem(item, attempt + 1);
    noteProviders(conversation.messages, availability, gate);

    const { messages, runs, usage } = conversation;
    const last = runs.at(-1);
    const used = {
      resolvedMode: last?.mode ?? null,
      agentsUsed: [...new Set(messages.flatMap((m) => (m.agentId ? [m.agentId] : [])))],
      models: [...new Set(messages.flatMap((m) => (m.modelId ? [m.modelId] : [])))],
      degraded: runs.some((run) => run.status === 'completed_degraded'),
    };

    const { absent } = conversation;
    const incomplete: Partial<ItemResult> = {
      outcome: 'infra',
      errorCode: 'TEAM_INCOMPLETE',
      detail: withoutHomeDir(`Not answered by the whole team. ${[...absent].map(([id, a]) => `${id}: ${a.detail}`).join('; ')}`),
    };

    if (entry.mode === 'parallel') {
      // Agents answer one message independently, but a follow-up also shows them each other's replies.
      if (absent.size > 0 && runs.length > 1) problem ??= incomplete;
      return team.map((agent) => {
        const own = messages.filter((m) => m.agentId === agent);
        const answer = judged.find((j) => j.agent === agent);
        const ownAbsence = absent.get(agent);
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
          ...(ownAbsence
            ? { outcome: 'infra' as const, errorCode: ownAbsence.code, detail: withoutHomeDir(ownAbsence.detail) }
            : (problem ?? fromJudged(answer ? [answer] : []))),
        };
      });
    }
    if (!problem && absent.size > 0) problem = { finalText: fromJudged(judged).finalText ?? null, ...incomplete };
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
