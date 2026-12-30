import { setTimeout as sleep } from 'node:timers/promises';
import type {
  MessageRecord,
  ProviderHealth,
  ProviderId,
  QualityTier,
  RouteDecision,
  RunRecord,
} from '../src/shared/types.js';
import { ApiFailure, type BenchClient, type StartRunBody, type ThreadChoices, type ThreadDetail } from './client.js';
import type { Entry } from './types.js';

/** The app or a provider failed, so there is no answer to judge. */
export class InfraError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly agent: ProviderId | null = null,
    /** Set when the app refuses every further run, for every provider. */
    readonly endsBenchmark = false,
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

/** What kept an agent from taking part in a team it belongs to. */
export interface Absence {
  code: string;
  detail: string;
}

/** Why the app would leave this provider out of a run right now, or null when it would not. */
export function whyLeftOut(health: ProviderHealth | undefined): Absence | null {
  if (!health) return null;
  const cause = health.lastErrorCode ? ` (${health.lastErrorCode})` : '';
  if (health.circuitState === 'open_infra') {
    return { code: 'PROVIDER_PAUSED', detail: `paused by the app after repeated failures${cause}` };
  }
  if (health.ready && health.circuitState !== 'open_quota' && health.circuitState !== 'open_auth') return null;
  return { code: health.lastErrorCode ?? 'PROVIDER_UNAVAILABLE', detail: `not ready${cause}` };
}

const RUNNING = new Set(['queued', 'running', 'waiting_steer']);
const FAST_POLL_MS = 100;
const SLOW_POLL_MS = 750;
const FAST_POLL_WINDOW_MS = 10_000;

export function routingOf(run: RunRecord): RouteDecision | null {
  return (run.configSnapshot.routing as RouteDecision | undefined) ?? null;
}

function isUsable(message: MessageRecord): boolean {
  return message.status === 'completed' && message.content.trim().length > 0;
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
  const usable = messages.filter(isUsable);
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
  /** What is chosen for the conversation before its first message. */
  choices?: ThreadChoices;
  /** Starts a message in another way than the app's own request for it. */
  begin?: (threadId: string, body: StartRunBody) => Promise<RunRecord>;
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
  /** Agents that should have taken part in a turn but did not, so the answer is not the team's. */
  readonly absent = new Map<ProviderId, Absence>();
  private threadId: string | null = null;
  private leftOut = new Map<ProviderId, Absence>();

  constructor(private readonly opts: ConversationOptions) {}

  private async start(prompt: string): Promise<RunRecord> {
    const { client, entry, agents, quality } = this.opts;
    this.threadId ??= await client.createThread('Benchmark', this.opts.choices);
    const begin = this.opts.begin ?? ((threadId, body) => client.startRun(threadId, body));
    const run = await begin(this.threadId, {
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

    const health = await client.health(false).catch(() => []);
    this.leftOut = new Map(
      agents.flatMap((id) => {
        const reason = whyLeftOut(health.find((h) => h.provider === id));
        return reason ? [[id, reason]] : [];
      }),
    );
    for (const id of agents.filter((agent) => !run.selectedAgents.includes(agent))) {
      const reason = this.leftOut.get(id);
      // Auto may well choose one model, but not because the others were missing.
      if (entry.mode === 'auto' && !reason && source !== 'single_healthy') continue;
      const { code, detail } = reason ?? { code: 'PROVIDER_UNAVAILABLE', detail: 'not available when the run started' };
      this.absent.set(id, { code, detail: `not asked, because it was ${detail}` });
    }
    return run;
  }

  /** Notes the team members that contributed nothing to the turn that began at `since`. */
  private noteAbsent(run: RunRecord, messages: readonly MessageRecord[], since: number): void {
    if (run.selectedAgents.length < 2) return;
    for (const id of run.selectedAgents) {
      const own = messages.filter((m) => m.runId === run.id && m.agentId === id && m.createdAt >= since);
      if (own.some(isUsable)) continue;
      if (own.length > 0) {
        const { code, message } = infraFrom(own.find((m) => m.errorCode) ?? own[0], run);
        this.absent.set(id, { code, detail: message });
      } else if (this.leftOut.has(id)) {
        this.absent.set(id, this.leftOut.get(id)!);
      }
      // Otherwise the team's own plan gave it nothing to do.
    }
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
      if (err instanceof ApiFailure) throw new InfraError(err.code, err.message, null, err.status === 402);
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
    this.noteAbsent(run, detail.messages, startedAt);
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
