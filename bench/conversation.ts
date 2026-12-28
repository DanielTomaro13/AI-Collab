import { setTimeout as sleep } from 'node:timers/promises';
import type { MessageRecord, ProviderId, QualityTier, RouteDecision, RunRecord } from '../src/shared/types.js';
import { ApiFailure, type BenchClient, type ThreadDetail } from './client.js';
import type { Entry } from './types.js';

/** The app or a provider failed, so there is no answer to judge. */
export class InfraError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly agent: ProviderId | null = null,
  ) {
    super(message);
    this.name = 'InfraError';
  }
}

/** The check could not be set up (for example a correction came too late), so nothing was tested. */
export class NotTestedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotTestedError';
  }
}

export interface TurnAnswer {
  agent: ProviderId | null;
  text: string;
  message: MessageRecord;
}

export interface Turn {
  run: RunRecord;
  messages: MessageRecord[];
  /** One final answer, or one per agent when replies are shown side by side. */
  answers: TurnAnswer[];
  /** Agents that were asked side by side but gave no usable reply. */
  failures: InfraError[];
}

export interface Usage {
  latencyMs: number;
  modelMessages: number;
  routerCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  estimatedCostUsd: number | null;
}

const RUNNING = new Set(['queued', 'running', 'waiting_steer']);
const FAST_POLL_MS = 100;
const SLOW_POLL_MS = 750;
const FAST_POLL_WINDOW_MS = 10_000;

export function routingOf(run: RunRecord): RouteDecision | null {
  return (run.configSnapshot.routing as RouteDecision | undefined) ?? null;
}

function infraFrom(message: MessageRecord | undefined, run: RunRecord): InfraError {
  if (message && message.status === 'completed') {
    return new InfraError('EMPTY_REPLY', 'The provider finished without any text.', message.agentId);
  }
  const code = message?.errorCode ?? run.errorCode ?? 'NO_FINAL_ANSWER';
  return new InfraError(code, message?.errorDetail ?? run.errorMessage ?? `Run ended as ${run.status}.`, message?.agentId ?? null);
}

/** Picks what the app presents as the result of a run. */
export function readTurn(run: RunRecord, allMessages: readonly MessageRecord[]): Turn {
  const messages = allMessages.filter((m) => m.runId === run.id && m.role === 'assistant');
  const usable = messages.filter((m) => m.status === 'completed' && m.content.trim().length > 0);
  const toAnswer = (message: MessageRecord): TurnAnswer => ({ agent: message.agentId, text: message.content, message });
  const turn = (answers: TurnAnswer[], failures: InfraError[] = []): Turn => ({ run, messages, answers, failures });

  if (run.status === 'aborted' || run.status === 'interrupted' || run.status === 'failed') {
    throw infraFrom(messages.find((m) => m.errorCode), run);
  }
  if (run.mode === 'parallel') {
    const replies = messages.filter((m) => m.kind === 'reply');
    const failures = replies.filter((m) => !usable.includes(m)).map((m) => infraFrom(m, run));
    if (failures.length === replies.length) throw failures[0] ?? infraFrom(undefined, run);
    return turn(replies.filter((m) => usable.includes(m)).map(toAnswer), failures);
  }
  const finalKinds = ['team_converge', 'synthesis', 'relay_step'];
  const attempted = messages.filter((m) => finalKinds.includes(m.kind)).at(-1);
  if (attempted && usable.includes(attempted)) return turn([toAnswer(attempted)]);
  const replies = usable.filter((m) => m.kind === 'reply');
  // A team that shrank to one agent answers with a plain reply.
  if (!attempted && replies.length === 1) return turn([toAnswer(replies[0]!)]);
  throw infraFrom(attempted ?? messages.find((m) => m.errorCode), run);
}

export interface ConversationOptions {
  client: BenchClient;
  entry: Entry;
  agents: ProviderId[];
  quality: QualityTier;
  timeoutMs: number;
  signal: AbortSignal;
}

/** One thread in the app, driven the way a person would use one mode. */
export class Conversation {
  readonly usage: Usage = {
    latencyMs: 0,
    modelMessages: 0,
    routerCalls: 0,
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    estimatedCostUsd: null,
  };
  readonly messages: MessageRecord[] = [];
  runs: RunRecord[] = [];
  private threadId: string | null = null;

  constructor(private readonly opts: ConversationOptions) {}

  private async start(prompt: string): Promise<RunRecord> {
    const { client, entry, agents, quality } = this.opts;
    this.threadId ??= await client.createThread('Benchmark');
    const run = await client.startRun(this.threadId, {
      content: prompt,
      quality,
      ...(entry.mode === 'auto'
        ? { routing: 'auto' as const }
        : {
            routing: 'manual' as const,
            mode: entry.mode === 'single' ? ('parallel' as const) : entry.mode,
            selectedAgents: agents,
          }),
    });
    const source = routingOf(run)?.source;
    if (source === 'llm' || source === 'heuristic_fallback') this.usage.routerCalls += 1;
    return run;
  }

  private async waitFor(runId: string, done: (detail: ThreadDetail, run: RunRecord) => boolean, deadline: number): Promise<ThreadDetail> {
    const started = Date.now();
    for (;;) {
      if (this.opts.signal.aborted) {
        await this.opts.client.stopRun(runId).catch(() => {});
        throw new NotTestedError('The benchmark was stopped.');
      }
      const detail = await this.opts.client.getThread(this.threadId!);
      const run = detail.runs.find((r) => r.id === runId);
      if (!run) throw new InfraError('RUN_MISSING', 'The run disappeared from its thread.');
      if (done(detail, run)) return detail;
      if (Date.now() > deadline) {
        await this.opts.client.stopRun(runId).catch(() => {});
        throw new InfraError('BENCH_TIMEOUT', `No result within ${Math.round(this.opts.timeoutMs / 1000)} seconds.`);
      }
      await sleep(Date.now() - started < FAST_POLL_WINDOW_MS ? FAST_POLL_MS : SLOW_POLL_MS);
    }
  }

  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof ApiFailure) throw new InfraError(err.code, err.message);
      if (err instanceof TypeError) throw new InfraError('SERVER_UNREACHABLE', err.message);
      throw err;
    } finally {
      await this.recordUsage();
    }
  }

  private async recordUsage(): Promise<void> {
    if (!this.threadId) return;
    const detail = await this.opts.client.getThread(this.threadId).catch(() => null);
    if (!detail) return;
    this.runs = detail.runs;
    const messages = detail.messages.filter((m) => m.role === 'assistant');
    this.messages.splice(0, this.messages.length, ...messages);
    const sum = (pick: (m: MessageRecord) => number | null): number | null => {
      const values = messages.map(pick).filter((v): v is number => v !== null);
      return values.length > 0 ? values.reduce((a, b) => a + b, 0) : null;
    };
    this.usage.modelMessages = messages.length;
    this.usage.inputTokens = sum((m) => m.inputTokens);
    this.usage.outputTokens = sum((m) => m.outputTokens);
    this.usage.cachedTokens = sum((m) => m.cachedTokens);
    this.usage.estimatedCostUsd = sum((m) => m.estimatedCostUsd);
  }

  private async finish(runId: string, startedAt: number, deadline: number): Promise<Turn> {
    const detail = await this.waitFor(runId, (_, run) => !RUNNING.has(run.status), deadline);
    const run = detail.runs.find((r) => r.id === runId)!;
    this.usage.latencyMs += (run.finishedAt ?? Date.now()) - startedAt;
    return readTurn(run, detail.messages);
  }

  /** Sends a prompt and waits for the result. `during` runs while the agents are working. */
  ask(prompt: string, during?: (runId: string, deadline: number) => Promise<void>): Promise<Turn> {
    return this.guarded(async () => {
      const startedAt = Date.now();
      const deadline = startedAt + this.opts.timeoutMs;
      const run = await this.start(prompt);
      if (during) {
        try {
          await during(run.id, deadline);
        } catch (err) {
          await this.opts.client.stopRun(run.id).catch(() => {});
          throw err;
        }
      }
      return this.finish(run.id, startedAt, deadline);
    });
  }

  /** Sends a correction as soon as `when` is true. It must reach the run before the final step starts. */
  async correct(runId: string, deadline: number, text: string, when: (detail: ThreadDetail) => boolean): Promise<void> {
    const detail = await this.waitFor(runId, (d, run) => when(d) || !RUNNING.has(run.status), deadline);
    if (!RUNNING.has(detail.runs.find((r) => r.id === runId)!.status)) {
      throw new NotTestedError('The run ended before the correction could be sent.');
    }
    if ((await this.opts.client.interject(runId, text)) === 'next_round') {
      throw new NotTestedError('The correction arrived after the final step had started.');
    }
  }

  anotherRound(runId: string, steer: string): Promise<Turn> {
    return this.guarded(async () => {
      const startedAt = Date.now();
      await this.opts.client.anotherRound(runId, steer);
      const turn = await this.finish(runId, startedAt, startedAt + this.opts.timeoutMs);
      if (turn.answers.every((a) => a.message.createdAt < startedAt)) {
        throw new InfraError(turn.run.errorCode ?? 'NO_FINAL_ANSWER', 'The extra round produced no new answer.');
      }
      return turn;
    });
  }

  /** Learns how a prompt is routed, then stops the run at once so it costs as little as possible. */
  route(prompt: string): Promise<RouteDecision> {
    return this.guarded(async () => {
      const startedAt = Date.now();
      const run = await this.start(prompt);
      this.usage.latencyMs += Date.now() - startedAt;
      await this.opts.client.stopRun(run.id).catch(() => {});
      const routing = routingOf(run);
      if (!routing) throw new InfraError('NO_ROUTING', 'The run carries no routing decision.');
      return routing;
    });
  }
}
