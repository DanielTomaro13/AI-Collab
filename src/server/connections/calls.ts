import { randomUUID } from 'node:crypto';
import { mayHaveAnswered, TOOL_LIMITS, type AskedBecause, type CallReason, type CallState } from '../../shared/connections.js';
import type { AppConfig } from '../config.js';
import { scanForSecrets } from '../hooks/secret-guard.js';
import type { Logger } from '../logger.js';
import { addressesElsewhere, textsIn } from './addresses.js';
import { callDigest } from './digest.js';
import type { CallWatch, ToolAnswer } from './gateway.js';
import { isObject } from './json-rpc.js';
import { cleanResult, partsOf, sayWhyNot, serviceWords, type EndOfCall, type ResultOfCall } from './results.js';
import type { RunFacts } from './run-facts.js';
import { toolKey, type ConnectionStore } from './store.js';
import { READ_MORE, type TurnTool } from './turn-tools.js';
import { oneLine } from './tools.js';
import { ServiceError, type CallRow, type ConnectionTool, type GatewayTurn, type JsonObject, type NewCall, type OpenService, type ServiceClient } from './types.js';

/** How often a call that waits looks whether it was decided. The page on the Mac answers from a process of its own. */
const LOOK_MS = 1_000;
/** More than this many characters are a lot for looking something up. */
const LONG_CHARS = 2_000;

export interface CallDeps {
  store: ConnectionStore;
  runs: RunFacts;
  config: AppConfig;
  logger: Logger;
  openService: OpenService;
  /** A question came or went, or a step came to its end. `waiting` counts the questions of the conversation. */
  publish(event: { threadId: string; runId: string; messageId: string; waiting: number }): void;
  notify(what: 'question' | 'sign_in', threadId: string): void;
  now(): number;
  lookMs?: number;
}

/** Ends a call, with what is noted down about it. */
class CallEnd extends Error {
  constructor(
    readonly state: CallState,
    readonly reason: CallReason | null,
    readonly words: string | null = null,
    /** Why the owner had to be asked, when that is what it failed for. */
    readonly because: AskedBecause | null = null,
  ) {
    super(reason ?? state);
  }
}

/** A call on its way. */
interface Step {
  /** Which one of this answer. */
  number: number;
  row: NewCall;
  /** Why the owner is asked whatever the rule says, as far as the values alone decide it. */
  because: AskedBecause | null;
  isStored: boolean;
  /** From here on nobody can say that nothing was done. */
  isOut: boolean;
  /** The owner said yes to these values. `after` is the same step as they knew it then, already done. */
  yes: { after: string | undefined } | null;
  watch: CallWatch;
}

const no = (text: string): ToolAnswer => ({ text, isError: true });

/** Goes on after this time, or at once when nobody waits any more. */
const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const over = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', over);
      resolve();
    };
    const timer = setTimeout(over, ms);
    signal.addEventListener('abort', over, { once: true });
  });

/** What it fails with is only of interest to whoever still waits for it. */
function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stopped = (): void => reject(new CallEnd('stopped', 'program_gone'));
    if (signal.aborted) stopped();
    signal.addEventListener('abort', stopped, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stopped));
  });
}

/**
 * The calls of one agent for one message. Nothing goes out but a tool that runs without asking, or exactly the values
 * that the owner said yes to, and only while all three places allow it.
 */
export class TurnCalls {
  /** Open connections, each with its tools compared since it was opened. */
  private readonly sessions = new Map<string, Promise<ServiceClient>>();
  /** What came back in this turn, to read on in it. */
  private readonly results = new Map<string, { id: string; row: NewCall; at: number }>();
  private readonly over = new AbortController();
  private count = 0;

  constructor(
    private readonly deps: CallDeps,
    private readonly turn: GatewayTurn,
    private readonly tools: readonly TurnTool[],
  ) {}

  async call(given: string, args: unknown, watch: CallWatch): Promise<ToolAnswer> {
    if (given === READ_MORE.given) return this.readMore(args);
    const tool = this.tools.find((known) => known.given === given);
    if (!tool) return no('There is no such tool.');
    if (!isObject(args)) return no('The values of a tool stand in one object.');
    const others = Object.keys(args).filter((name) => !Object.hasOwn((tool.schema.properties as JsonObject | undefined) ?? {}, name));
    if (others.length > 0 && !tool.schema.additionalProperties) {
      return no(`Nothing was sent. This tool does not know ${others.slice(0, 5).map((name) => JSON.stringify(oneLine(name, 60))).join(', ')}.`);
    }
    this.count += 1;
    const step = this.stepOf(tool, args, watch, others.length > 0);
    try {
      if (this.count > TOOL_LIMITS.callsInAnswer) {
        // One is enough on the list, however often an agent tries.
        if (this.count > TOOL_LIMITS.callsInAnswer + 1) return no(sayWhyNot({ state: 'refused', reason: 'too_many', words: null }, tool.connection.name));
        throw new CallEnd('refused', 'too_many');
      }
      if (Buffer.byteLength(step.row.argsJson) > TOOL_LIMITS.argsBytes) {
        step.row = { ...step.row, argsJson: '{}' };
        throw new CallEnd('refused', 'too_big');
      }
      return await this.carryOut(step);
    } catch (error) {
      return this.end(step, error instanceof CallEnd ? error : this.endOf(step, error));
    }
  }

  /** The connections that it opened are closed. Calls that are still open end with their own signal. */
  close(): void {
    this.over.abort();
    for (const id of this.sessions.keys()) this.drop(id);
  }

  private stepOf(tool: TurnTool, args: JsonObject, watch: CallWatch, hasOther: boolean): Step {
    const { threadId, runId, messageId, agent } = this.turn;
    const { connection, name, title } = tool;
    const now = this.toolNow(connection.id, name) ?? tool;
    return {
      number: this.count,
      row: {
        id: randomUUID(), threadId, runId, messageId, agentId: agent, connectionId: connection.id, connectionName: connection.name, tool: name, title,
        looks: now.looks, argsJson: JSON.stringify(args), digest: callDigest(connection.id, tool, args), state: 'waiting', askedAt: this.deps.now(),
      },
      because: this.oddities(tool, now.looks, args) ?? (hasOther ? 'unlisted' : null),
      isStored: false,
      isOut: false,
      yes: null,
      watch,
    };
  }

  /** What is in the values that the owner should see before it goes out, whatever the rule is. */
  private oddities(tool: TurnTool, looks: boolean, args: JsonObject): AskedBecause | null {
    const json = JSON.stringify(args);
    if (Buffer.byteLength(json) > TOOL_LIMITS.argsBytes) return null;
    if ([json, ...textsIn(args)].some((text) => scanForSecrets(text).hasSecrets)) return 'secret';
    const connection = this.deps.store.get(tool.connection.id);
    const ownWords = this.deps.runs.ownWords(this.turn.runId);
    if (connection && addressesElsewhere(args, { looks, connection, ownWords }).length > 0) return 'address';
    return looks && json.length > LONG_CHARS ? 'long' : null;
  }

  private toolNow(connectionId: string, name: string): ConnectionTool | undefined {
    return this.deps.store.get(connectionId)?.tools.find((tool) => tool.name === name);
  }

  // --- May it go out? ---

  /** Asked again and again until the last moment. */
  private objection({ row, isStored }: Step): CallReason | null {
    const { store } = this.deps;
    // What is on record is what goes out.
    const reason = store.objection((isStored && store.call(row.id)) || row);
    if (reason) return reason;
    const { looks } = this.toolNow(row.connectionId, row.tool)!;
    return looks === row.looks && (looks || this.turn.may === 'act') ? null : 'tool_changed';
  }

  /** Why the owner has to say yes to this step, or null when it may go out as it is. */
  private needsYes({ row, because, yes }: Step): AskedBecause | null {
    const { store } = this.deps;
    const same = row.looks ? undefined : store.sameChangeBefore(row)?.id;
    if (yes) return same === yes.after ? null : 'again';
    if (because === 'secret' || !same) return because ?? this.ruleOf(row);
    return 'again';
  }

  private ruleOf(row: NewCall): AskedBecause | null {
    const { store, runs } = this.deps;
    const tool = this.toolNow(row.connectionId, row.tool);
    if (!tool) return 'rule';
    const { unattended, ceiling } = this.turn;
    if (!unattended && store.onIn(row.threadId)[row.connectionId]?.includes(toolKey(tool))) return null;
    if (tool.rule !== 'free') return 'rule';
    // The owner said yes to this tool together with everything that the scheduled task reads.
    if (unattended && ceiling?.includes(`${row.connectionId}:${toolKey(tool)}`)) return null;
    const isFromElsewhere = (call: CallRow): boolean => call.connectionId !== row.connectionId && mayHaveAnswered(call);
    // What came from another computer or company counts like what another connection brought.
    const isMixed = (run: string): boolean => store.callsIn(run).some(isFromElsewhere) || runs.hasProjectText(run) || runs.linkedWriters(run).length > 0;
    return runs.ofQuestion(row.runId).some(isMixed) ? 'mixed' : null;
  }

  /** Whether asking makes sense: nobody is there, does not answer, or has a pile of questions already. */
  private whyNotAsk({ row }: Step): CallReason | null {
    if (this.turn.unattended) return 'unattended';
    const calls = this.deps.store.callsIn(row.runId);
    const ranOut = Math.max(...calls.map((call) => (call.reason === 'nobody' && call.untilAt !== null ? call.endedAt! : -1)));
    const isBack = calls.some((call) => call.decidedBy === 'owner' && call.decidedAt! >= ranOut);
    const isPile = calls.filter((call) => call.state === 'waiting').length >= TOOL_LIMITS.questionsInRun;
    return (ranOut >= 0 && !isBack) || isPile ? 'nobody' : null;
  }

  // --- The way of a call ---

  private async carryOut(step: Step): Promise<ToolAnswer> {
    const { store, now } = this.deps;
    const { signal } = step.watch;
    this.check(step);
    const known = this.needsYes(step);
    if (known) this.checkAsk(step, known);
    for (;;) {
      // Compared with what the service offers now, before anybody is asked and before anything goes out.
      const client = await orStopped(this.open(step.row.connectionId), signal);
      this.check(step);
      const because = this.needsYes(step);
      if (because) {
        await this.ask(step, because);
        continue;
      }
      if (!step.isStored) this.store(step, { state: 'allowed', decidedBy: 'rule', decidedAt: now() });
      const isFine = (): boolean => !signal.aborted && this.objection(step) === null && this.needsYes(step) === null;
      if (store.begin(step.row.id, ['allowed'], isFine, { sentAt: now() })) return this.send(step, client);
      this.checkState(step);
    }
  }

  private check(step: Step): void {
    if (step.watch.signal.aborted) throw new CallEnd('stopped', 'program_gone');
    const reason = this.objection(step);
    if (reason) throw new CallEnd('refused', reason);
  }

  private checkAsk(step: Step, because: AskedBecause): void {
    const reason = this.whyNotAsk(step);
    if (reason) throw new CallEnd('refused', reason, null, reason === 'unattended' ? because : null);
  }

  /** It ended meanwhile, by the hand of the owner or because its conversation is gone. */
  private checkState({ row }: Step): CallState {
    const { state = 'stopped', reason = null, words = null } = this.deps.store.call(row.id) ?? {};
    if (state !== 'waiting' && state !== 'allowed') throw new CallEnd(state, reason, words);
    return state;
  }

  private store(step: Step, patch: Partial<NewCall> & Pick<NewCall, 'state'>): void {
    step.row = { ...step.row, ...patch };
    this.deps.store.insertCall(step.row);
    step.isStored = true;
  }

  /** Returns once the step is allowed. */
  private async ask(step: Step, because: AskedBecause): Promise<void> {
    const { store, now, config, notify } = this.deps;
    const { row, watch } = step;
    this.checkAsk(step, because);
    const after = store.sameChangeBefore(row)?.id;
    const isFirst = !this.hasOpenNotice(row);
    const question = { askedBecause: because, askedAt: now(), untilAt: now() + config.toolYesTimeoutMs, decidedBy: null, decidedOn: null, decidedAt: null };
    if (!step.isStored) this.store(step, { state: 'waiting', ...question });
    else if (!store.move(row.id, ['allowed'], 'waiting', question)) this.checkState(step);
    step.yes = null;
    this.publish(row);
    if (isFirst) notify('question', row.threadId);
    const answered = watch.ownerWaits();
    try {
      if (await this.isYes(step, question.untilAt)) step.yes = { after };
    } finally {
      answered();
    }
    this.publish(row);
  }

  /** One notice for a run, until the owner was there: they answered, or did something that ended a question. */
  private hasOpenNotice({ runId }: NewCall): boolean {
    const asked = this.deps.store.callsIn(runId).filter((call) => call.untilAt !== null);
    const isSeen = (call: CallRow): boolean => call.decidedBy !== null || call.reason === 'switched_off';
    const seenAt = Math.max(0, ...asked.filter(isSeen).map((call) => call.decidedAt ?? call.endedAt!));
    return asked.some((call) => !isSeen(call) && call.askedAt >= seenAt);
  }

  /** True after the yes of the owner, false when the step needs none any more. Everything else ends the call. */
  private async isYes(step: Step, untilAt: number): Promise<boolean> {
    const { store, now, lookMs = LOOK_MS } = this.deps;
    const { row, watch } = step;
    for (;;) {
      if (this.checkState(step) === 'allowed') return true;
      this.check(step);
      // An answer that comes in this very moment counts.
      if (now() >= untilAt && store.move(row.id, ['waiting'], 'refused', { reason: 'nobody', endedAt: now() })) throw new CallEnd('refused', 'nobody');
      if (this.needsYes(step) === null && store.move(row.id, ['waiting'], 'allowed', { decidedBy: 'rule', decidedAt: now() })) return false;
      await pause(lookMs, watch.signal);
    }
  }

  private async send(step: Step, client: ServiceClient): Promise<ToolAnswer> {
    const { store, now, config } = this.deps;
    const { row, watch } = step;
    step.isOut = true;
    this.publish(row);
    const args = JSON.parse(store.call(row.id)!.argsJson) as JsonObject;
    const result = await client.call(row.tool, args, { signal: watch.signal, onSent: watch.wentOut });
    if (result.isError) throw new CallEnd('failed', 'service_error', serviceWords(result.text, config.secretGuardMode));
    const at = now();
    store.move(row.id, ['running'], 'done', { endedAt: at });
    const clean = cleanResult(result.text, config.secretGuardMode);
    store.keepResult(row.id, clean);
    this.tell(step, 'used');
    const call = `c_${step.number}`;
    this.results.set(call, { id: row.id, row, at });
    return { text: partsOf(this.resultOf(call, clean.text)!, this.turn.agent)[0]!, isError: false };
  }

  /** What became of a call that failed. A change without an answer may have been made, so it is not sent again. */
  private endOf({ row, isOut, watch }: Step, error: unknown): CallEnd {
    const { logger, config } = this.deps;
    if (!(error instanceof ServiceError)) logger.warn('connection_call_failed', { connection: row.connectionId, error: String(error) });
    if (!(error instanceof ServiceError) && !isOut) return new CallEnd('stopped', null);
    const kind = error instanceof ServiceError ? error.kind : 'lost';
    const isStopped = watch.signal.aborted;
    if (kind === 'away' || kind === 'sign_in' || kind === 'lost') this.drop(row.connectionId);
    if ((kind === 'slow' || kind === 'lost') && !row.looks) return new CallEnd('unknown', kind === 'slow' ? 'too_slow' : 'lost');
    if (isStopped) return new CallEnd('stopped', 'program_gone');
    if (kind === 'slow' || kind === 'lost') return new CallEnd('failed', kind === 'slow' ? 'too_slow' : 'lost');
    if (kind === 'refused') return new CallEnd('failed', 'service_error', serviceWords((error as Error).message, config.secretGuardMode));
    return this.unavailable(row.connectionId, kind);
  }

  /** Notes down for the owner why a connection does not work now. Nothing was done. */
  private unavailable(connectionId: string, kind: ServiceError['kind']): CallEnd {
    const { store, notify } = this.deps;
    if (kind !== 'slow' && kind !== 'lost') {
      const isNews = store.get(connectionId)?.problem?.kind !== kind;
      if (isNews) store.setProblem(connectionId, kind);
      if (isNews && kind === 'sign_in') notify('sign_in', this.turn.threadId);
    }
    return new CallEnd('failed', kind === 'sign_in' ? 'sign_in' : 'away');
  }

  /** Notes the end down, once, and says it to the agent. */
  private end(step: Step, end: CallEnd): ToolAnswer {
    const { store, now } = this.deps;
    const { state, reason, words, because } = end;
    let known: EndOfCall = { state, reason, words };
    try {
      const patch = { reason, words, endedAt: now(), ...(because ? { askedBecause: because } : {}) };
      if (!step.isStored) this.store(step, { state, ...patch });
      else if (!store.move(step.row.id, ['waiting', 'allowed', 'running'], state, patch)) known = store.call(step.row.id) ?? known;
      this.tell(step, state === 'failed' || state === 'unknown' ? 'failed' : 'refused');
    } catch (error) {
      // The conversation was deleted meanwhile, and its steps with it.
      this.deps.logger.info('connection_call_not_noted', { error: String(error) });
    }
    return no(sayWhyNot(known, step.row.connectionName));
  }

  private tell({ row }: Step, outcome: 'used' | 'refused' | 'failed'): void {
    this.turn.onActivity({ kind: 'connection', detail: `${row.connectionName}, ${row.title}`, outcome, callId: row.id });
    this.publish(row);
  }

  private publish({ threadId, runId, messageId }: NewCall): void {
    const waiting = this.deps.store.waiting().find((entry) => entry.threadId === threadId)?.calls ?? 0;
    this.deps.publish({ threadId, runId, messageId, waiting });
  }

  // --- Connections and what came back ---

  private open(id: string): Promise<ServiceClient> {
    const known = this.sessions.get(id);
    if (known) return known;
    const opening = this.openAnew(id);
    this.sessions.set(id, opening);
    opening.catch(() => {
      if (this.sessions.get(id) === opening) this.sessions.delete(id);
    });
    return opening;
  }

  /** The tools are compared each time, because a service may offer others under the same names by now. */
  private async openAnew(id: string): Promise<ServiceClient> {
    const { store, openService } = this.deps;
    const connection = store.get(id);
    if (!connection) throw new CallEnd('refused', 'switched_off');
    let client: ServiceClient | undefined;
    try {
      client = await openService(connection, this.over.signal);
      store.takeNews(id, await client.listTools(this.over.signal));
    } catch (error) {
      void client?.close().catch(() => {});
      if (this.over.signal.aborted) throw new CallEnd('stopped', 'program_gone');
      throw this.unavailable(id, error instanceof ServiceError ? error.kind : 'away');
    }
    if (store.get(id)?.problem) store.setProblem(id, null);
    return client;
  }

  private drop(id: string): void {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    session?.then((client) => client.close()).catch(() => {});
  }

  private resultOf(call: string, text = this.deps.store.call(this.results.get(call)?.id ?? '')?.resultText): ResultOfCall | null {
    const known = this.results.get(call);
    if (!known || text === null || text === undefined) return null;
    return { call, service: known.row.connectionName, title: known.row.title, at: known.at, text };
  }

  /** What came back earlier in this turn, as long as the agent may still use the tool that it came from. */
  private readMore(args: unknown): ToolAnswer {
    const { call, part } = isObject(args) ? args : {};
    const known = typeof call === 'string' ? this.results.get(call) : undefined;
    const reason = known && this.deps.store.objection(known.row);
    if (known && reason) return no(sayWhyNot({ state: 'refused', reason, words: null }, known.row.connectionName));
    const result = known && this.resultOf(call as string);
    if (!result) return no('There is no such call in this answer.');
    const parts = partsOf(result, this.turn.agent);
    const text = parts[Number(part) - 1];
    return text === undefined ? no(`It has ${parts.length === 1 ? '1 part' : `${parts.length} parts`}.`) : { text, isError: false };
  }
}
