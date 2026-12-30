import { setTimeout as sleep } from 'node:timers/promises';
import { ERROR_CODES } from '../../shared/errors.js';
import type { AnswerStage } from '../../shared/linked.js';
import type { AdapterEvent, QualityTier } from '../../shared/types.js';
import { howReplyEnded } from '../adapters/api-replies.js';
import { ranOutOfTime } from '../adapters/reply-checks.js';
import { piecesOf, readText, type SafeResponse } from '../connections/safe-fetch.js';
import { askServer, type AskOptions } from './ask.js';
import { chatBody, loadingBody, ollamaBody, plainerForm, USUAL_FORM, type Form, type Picture, type Question } from './body.js';
import { learnedFactor, PICTURE_TOKENS, tokensOf } from './fit.js';
import { hasPower, withoutPower } from './marks.js';
import type { Meter } from './money.js';
import { problemIn, problemOf, Trouble, wordsFor, type ErrorEvent, type Problem } from './problems.js';
import { withoutCircle, withoutMarks } from './repeats.js';
import { AnswerReader, BrokenAnswer, STREAM_LIMITS, type Timing } from './stream.js';
import type { LinkedAi, OpenLink } from './types.js';

const MINUTE = 60_000;

/** How long a linked AI may take, in milliseconds. Tests set shorter ones. */
export const LINKED_LIMITS = {
  loadMs: 10 * MINUTE,
  /** At home, from the question to the first word. More where the computer is known to read more slowly. */
  firstWordMs: 10 * MINUTE,
  /** At home, the whole answer without loading. */
  answerMs: 30 * MINUTE,
  /** For a short question that computes nothing. */
  lookMs: 10_000,
  /** The numbers of tokens come behind the end of an answer. */
  behindEndMs: 2_000,
  /** Before another try. */
  pausesMs: [2_000, 8_000],
  longestPauseMs: 30_000,
  /** Between two looks whether a model is loaded by now, and whether the AI is still linked. */
  tickMs: 1_000,
  /** A clock that rings later than this belongs to a computer that slept in between. */
  sleptMs: 10_000,
};
export type LinkedLimits = typeof LINKED_LIMITS;

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
/** What a server found too long is built again with a quarter less, so often at most. */
const MOST_SHORTER = 4;
const SHORTER = 0.75;

/** What stays true about a server until the app starts again. */
export interface Learned {
  /** By address, model and quality. */
  forms: Map<string, Form>;
  /** Addresses where Ollama itself answered. */
  areOllama: Set<string>;
  /** Addresses that cannot count a question before they read it. */
  cannotCount: Set<string>;
}
export const nothingLearned = (): Learned => ({ forms: new Map(), areOllama: new Set(), cannotCount: new Set() });

type Emit = (event: AdapterEvent) => void;
type Texts = Pick<Question, 'systemPrompt' | 'prompt'>;

/** One question to one linked AI, with everything that ends it. */
export interface Turn {
  link: OpenLink;
  quality: QualityTier;
  texts: Texts;
  pictures: readonly Picture[];
  /** Tokens for system prompt, question and pictures. */
  room: number;
  answerTokens: number;
  shorter?: (room: number) => Texts | null;
  /** For what a caller can only use whole. */
  needsWhole?: boolean;
  meter: Meter;
  limits: LinkedLimits;
  stallMs: number;
  wallMs: number;
  signal: AbortSignal;
  /** Why it may not go on, asked again and again. */
  mayNotGoOn?: () => ErrorEvent | null;
  learned: Learned;
  /** Whether its computer answered. */
  onSeen?: (isThere: boolean) => void;
  onCounted?: (factor: number) => void;
  /** After a good answer: how fast it reads and writes, as far as anybody knows. */
  onTimed?: (timing: Timing) => void;
}

/** What ends an answer from outside, with the words for it. */
class Stopped {
  constructor(readonly event: ErrorEvent) {}
}

export const problemEvent = (code: ErrorEvent['code'], message: string): ErrorEvent => ({ type: 'error', code, message, retryable: false });
/** It refuses a question that is too long by itself, and never cuts one without a word. */
const refusesItself = ({ choice, speaks, place }: LinkedAi): boolean => speaks === 'ollama' || (choice === 'llama-cpp' && place !== 'company');

/** Hands on what `work` tells, as soon as it is there. `stop` is called when nobody listens any more. */
async function* toldBy(work: (emit: Emit) => Promise<void>, stop: () => void): AsyncGenerator<AdapterEvent, void, void> {
  const news: AdapterEvent[] = [];
  let isOver = false;
  let wake = (): void => {};
  const working = work((one) => {
    news.push(one);
    wake();
  }).finally(() => {
    isOver = true;
    wake();
  });
  // Whoever listens hears of an error at the end.
  working.catch(() => {});
  try {
    for (;;) {
      for (const one of news.splice(0)) yield one;
      if (news.length > 0) continue;
      if (isOver) break;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    stop();
    await working.catch(() => {});
  }
  await working;
}

/** Asks and reads one answer. Every ending sends `done` or one error, and before it what it cost. */
class Asking {
  private readonly stop = new AbortController();
  /** Waiting for a model that is being loaded does not count as answering. */
  private readsSince = Date.now();
  /** Of thinking or text. */
  private firstWordAt: number | null = null;
  private firstTextAt: number | null = null;
  private stage: AnswerStage | null = null;
  private wall: NodeJS.Timeout | undefined;
  private quiet: NodeJS.Timeout | undefined;
  private toldUsd = -1;
  private reader = new AnswerReader();
  private answerTokens: number;
  private texts: Texts;
  /** The server's own count of the question, where it can be asked. */
  private exact: number | null = null;

  constructor(
    private readonly turn: Turn,
    private readonly emit: Emit,
  ) {
    this.answerTokens = turn.answerTokens;
    this.texts = turn.texts;
  }

  end(): void {
    this.stop.abort(new Stopped(problemEvent(ERROR_CODES.RUN_ABORTED, `${this.ai.name} was stopped.`)));
  }

  async run(): Promise<void> {
    const { signal, limits } = this.turn;
    const onAbort = (): void => this.end();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const tick = setInterval(() => {
      const why = this.whyNotOn();
      if (why) this.stop.abort(new Stopped(why));
      else this.tellCost();
    }, limits.tickMs);
    try {
      await this.ask();
    } catch (error) {
      this.fail(error);
    } finally {
      clearInterval(tick);
      clearTimeout(this.wall);
      clearTimeout(this.quiet);
      signal.removeEventListener('abort', onAbort);
      this.stop.abort();
    }
  }

  private whyNotOn(): ErrorEvent | null {
    try {
      return this.turn.mayNotGoOn?.() ?? null;
    } catch {
      // The database closes before the last answers do. A second later it is asked again.
      return null;
    }
  }

  private get ai(): LinkedAi {
    return this.turn.link.ai;
  }
  private get model(): string {
    return this.ai.settings.models[this.turn.quality];
  }
  /** As it goes out. Files and texts of others can have marks in them that would steer the model. */
  private get question(): Question {
    const { systemPrompt, prompt } = this.texts;
    return { systemPrompt: withoutPower(systemPrompt), prompt: withoutPower(prompt), pictures: this.turn.pictures };
  }
  private get ours(): number {
    return tokensOf(this.texts.systemPrompt) + tokensOf(this.texts.prompt) + this.turn.pictures.length * PICTURE_TOKENS;
  }
  private get expected(): number {
    return this.exact ?? Math.ceil(this.ours * this.ai.settings.countFactor);
  }
  /** The same for the bill. That a service nobody knows counted little is no reason to count less the next time. */
  private get payable(): number {
    return this.turn.meter.isTrusted ? this.expected : Math.max(this.expected, this.ours);
  }

  private async ask(): Promise<void> {
    const { room } = this.turn;
    this.checkStop();
    // Whoever refuses a question that is too long decides that himself. The others may cut it and say nothing.
    if (!refusesItself(this.ai) && this.ours > room && !this.takeShorter(room)) throw new Trouble({ reason: 'too-long' });
    if (this.ai.speaks === 'ollama') await this.proveOllama();
    await this.askUntilAnswered();
  }

  private async askUntilAnswered(): Promise<void> {
    const { link, limits, learned } = this.turn;
    const { address, place, key } = link.permit;
    const formKey = [address, this.model, this.turn.quality].join(' ');
    let form = learned.forms.get(formKey) ?? USUAL_FORM;
    let shorter = 0;
    let pauses = 0;
    let isLowered = false;
    for (;;) {
      const sent = { was: false };
      try {
        if (this.ai.speaks === 'ollama' && !this.isInMemory) await this.loadModel();
        await this.countWhereItCan(form);
        if (this.turn.meter.isSpent(this.payable)) throw new Stopped(this.spent(`so ${this.ai.name} was not asked`));
        await this.answerTo(form, sent);
        learned.forms.set(formKey, form);
        return this.finish();
      } catch (error) {
        this.checkStop();
        const { text, thinking } = this.reader;
        const problem = problemOf(error, { place, ...(key ? { key } : {}) }, sent.was);
        this.turn.onSeen?.(problem.reason !== 'away');
        if (text || thinking) throw new Trouble(problem.reason === 'elsewhere' ? problem : { ...problem, reason: 'broke-off' });
        if (problem.reason === 'too-long') this.learn(this.ai.settings.context, true);
        const plainer = problem.reason === 'form' ? plainerForm(form, this.ai, problem.words) : null;
        const pauseMs = this.pauseBefore(problem, pauses);
        if (problem.reason === 'still-loading') await this.waitWhileLoading();
        else if (problem.reason === 'too-long' && shorter < MOST_SHORTER && this.takeShorter(this.ours * SHORTER)) shorter += 1;
        else if (plainer) form = plainer;
        else if (problem.affords && !isLowered) {
          // The service keeps back the money for the longest answer before it begins.
          isLowered = true;
          this.answerTokens = Math.min(this.answerTokens, Math.ceil(problem.affords / 2));
        } else if (pauseMs !== null) {
          pauses += 1;
          await this.wait(pauseMs);
        } else throw new Trouble(problem);
        this.readsSince = Date.now();
      }
      if (this.stage === 'loading' && Date.now() - this.loadsSince > limits.loadMs) throw new Trouble({ reason: 'slow-load' });
    }
  }

  /** Null: asking again would not help, or could cost money a second time. */
  private pauseBefore({ reason, waitMs }: Problem, before: number): number | null {
    const { pausesMs, longestPauseMs } = this.turn.limits;
    const usual = pausesMs[before];
    if (usual === undefined) return null;
    if (reason === 'away') return this.ai.place === 'company' ? usual : null;
    if (reason !== 'pause') return null;
    return waitMs === undefined ? usual : waitMs <= longestPauseMs ? Math.max(waitMs, 1) : null;
  }

  private takeShorter(room: number): boolean {
    const next = this.turn.shorter?.(Math.floor(room));
    if (!next) return false;
    this.texts = { systemPrompt: next.systemPrompt, prompt: next.prompt };
    this.exact = null;
    return true;
  }

  /** What a server counted corrects the estimate for the next question. */
  private learn(theirs: number, mayCut: boolean): void {
    if (this.turn.pictures.length > 0) return;
    const factor = learnedFactor(this.ai.settings.countFactor, { ours: this.ours, theirs, mayCut });
    if (factor !== null) this.turn.onCounted?.(factor);
  }

  // --- One request ---

  private send(path: string, o: Omit<AskOptions, 'signal'>, signal: AbortSignal): Promise<SafeResponse> {
    return askServer(this.turn.link, path, { ...o, signal });
  }

  /** Ollama's own ways stand beside `/v1`, whatever the owner typed. */
  private toOllama(path: string, o: Omit<AskOptions, 'signal'>, signal: AbortSignal): Promise<SafeResponse> {
    return this.send(path, { ...o, ...(/\/v1$/.test(this.turn.link.permit.address) ? { fromTop: true } : {}) }, signal);
  }

  /** A short request that only looks. */
  private async look(ask: (signal: AbortSignal) => Promise<SafeResponse>): Promise<{ status: number; body: unknown }> {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(this.turn.limits.lookMs)]);
    const response = await ask(signal);
    const text = await readText(response, MAX_ERROR_BYTES * 16);
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: null };
    }
  }

  /** The question itself, and its answer until it is complete. */
  private async answerTo(form: Form, sent: { was: boolean }): Promise<void> {
    const { link, meter, quality } = this.turn;
    const { ai, permit } = link;
    const isOllama = ai.speaks === 'ollama';
    const body = (isOllama ? ollamaBody : chatBody)(ai, quality, this.question, this.answerTokens, form);
    if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
      throw new Stopped(problemEvent(ERROR_CODES.VALIDATION_ERROR, 'The pictures are too large together. Send fewer of them.'));
    }
    this.reader = new AnswerReader();
    const giveUp = new AbortController();
    this.watchTime(giveUp);
    // llama.cpp is asked again and again while it loads. Only an answer says that it is done.
    if (isOllama || this.stage !== 'loading') this.setStage('reading');
    const signal = AbortSignal.any([this.stop.signal, giveUp.signal]);
    const o = { method: 'POST', body, onSent: () => (sent.was = true) } as const;
    let counts = false;
    try {
      const response = await (isOllama
        ? this.toOllama('/api/chat', o, signal)
        : this.send('/chat/completions', o, signal));
      if (response.status !== 200) {
        const said = await readText(response, MAX_ERROR_BYTES).catch(() => '');
        // Nobody takes money for a question that he refused.
        counts = true;
        throw new Trouble(problemIn(permit, response, said));
      }
      this.turn.onSeen?.(true);
      this.setStage('reading');
      meter.begin(this.payable);
      counts = true;
      await this.read(response, giveUp);
    } catch (error) {
      // Lost behind the question: nobody knows how far it came, so it counts.
      if (sent.was && !counts) meter.begin(this.payable);
      if (giveUp.signal.aborted && !this.stop.signal.aborted) throw giveUp.signal.reason;
      throw error;
    } finally {
      clearTimeout(this.quiet);
      clearTimeout(this.wall);
    }
  }

  private async read(response: SafeResponse, giveUp: AbortController): Promise<void> {
    const { meter, limits, stallMs, link } = this.turn;
    const { key } = link.permit;
    const isJson = /^application\/json\b/i.test(response.headers['content-type'] ?? '');
    const hasMarks = [this.texts.systemPrompt, this.texts.prompt].some(hasPower);
    const reader = (this.reader = new AnswerReader({ isJson, hasMarks, ...(key ? { key } : {}) }));
    const atHome = this.ai.place !== 'company';
    let isEnding = false;
    try {
      for await (const piece of piecesOf(response, STREAM_LIMITS.streamBytes)) {
        try {
          reader.push(piece);
        } finally {
          this.tell();
        }
        meter.counted(reader.counted);
        if (meter.isSpent()) throw new Stopped(this.spent(`so the answer of ${this.ai.name} stops here`));
        if (reader.isOver) break;
        if (reader.ending !== null) {
          if (!isEnding) this.keepQuiet(limits.behindEndMs, () => response.body.destroy());
          isEnding = true;
        } else if (!atHome || this.firstWordAt !== null) {
          // At home a sign of life while it reads says nothing about how long that takes.
          this.keepQuiet(stallMs, () => giveUp.abort(new Stopped(ranOutOfTime(this.ai.name, 'stall', stallMs))));
        }
      }
      reader.end();
    } catch (error) {
      // Whatever comes behind the end changes nothing about the answer.
      if (reader.ending === null || this.stop.signal.aborted || error instanceof Stopped) throw error;
    } finally {
      reader.flush();
      this.tell();
      meter.counted(reader.counted);
    }
    if (reader.ending === null) throw new BrokenAnswer('broke-off');
  }

  private tell(): void {
    for (const { kind, text } of this.reader.take()) {
      this.firstWordAt ??= Date.now();
      if (kind === 'text') this.firstTextAt ??= Date.now();
      this.turn.meter.wrote(text);
      this.emit({ type: kind === 'text' ? 'text_delta' : 'thinking_delta', text });
    }
  }

  // --- Time ---

  /** The time in which this computer slept is not time in which nothing came. What did come waits to be read. */
  private ring(clock: 'wall' | 'quiet', ms: number, then: () => void): void {
    const { sleptMs } = this.turn.limits;
    const due = Date.now() + ms;
    clearTimeout(this[clock]);
    this[clock] = setTimeout(() => {
      if (Date.now() - due <= sleptMs) then();
      // At a company the line is dead after a long sleep. The model on the desk goes on where it was.
      else this.ring(clock, clock === 'quiet' && this.ai.place === 'company' ? Math.min(ms, sleptMs) : ms, then);
    }, ms);
  }

  private keepQuiet(ms: number, then: () => void): void {
    this.ring('quiet', ms, then);
  }

  private watchTime(giveUp: AbortController): void {
    const { limits, stallMs, wallMs } = this.turn;
    const { name, place, settings } = this.ai;
    this.firstWordAt = this.firstTextAt = null;
    this.ring('wall', wallMs, () => giveUp.abort(new Stopped({ ...ranOutOfTime(name, 'wall', wallMs), retryable: false })));
    if (place === 'company') {
      this.keepQuiet(stallMs, () => giveUp.abort(new Stopped(ranOutOfTime(name, 'stall', stallMs))));
      return;
    }
    const readMs = settings.speed && settings.speed.reads > 0 ? (this.expected / settings.speed.reads) * 1_000 : 0;
    const ms = Math.max(limits.firstWordMs, 2 * readMs);
    const words = `${name} did not begin to write in ${Math.max(1, Math.round(ms / MINUTE))} minutes. Try again. It goes on where it stopped.`;
    this.keepQuiet(ms, () => giveUp.abort(new Stopped(problemEvent(ERROR_CODES.CLI_TIMEOUT_STALL, words))));
  }

  private async wait(ms: number): Promise<void> {
    await sleep(ms, undefined, { signal: this.stop.signal }).catch(() => {});
    this.checkStop();
  }

  private checkStop(): void {
    if (this.stop.signal.aborted) throw this.stop.signal.reason;
  }

  // --- Before the question ---

  private loadsSince = 0;
  /** Loaded for this question, or before it. A model with less room than was asked for never shows in the list as asked. */
  private isInMemory = false;

  private setStage(stage: AnswerStage): void {
    if (this.stage === stage) return;
    if (stage === 'loading') this.loadsSince = Date.now();
    else this.readsSince = Date.now();
    this.stage = stage;
    this.emit({ type: 'stage', stage });
  }

  /** llama.cpp answers at once that it still loads. Ollama answers when that is done. */
  private async waitWhileLoading(): Promise<void> {
    this.setStage('loading');
    await this.wait(this.turn.limits.tickMs);
  }

  /**
   * Other programs answer like Ollama and hand questions on. Only the real one knows that these two words cannot stand
   * together, and only it keeps a question on its computer because of `:local`.
   */
  private async proveOllama(): Promise<void> {
    const { learned, link } = this.turn;
    if (learned.areOllama.has(link.permit.address)) return;
    const { status, body } = await this.lookAtOllama('/api/show', JSON.stringify({ model: 'x:cloud:local' }));
    const said = JSON.stringify(body);
    if (status !== 400 || !/:local.*:cloud/.test(said)) {
      throw new Trouble([200, 400, 404].includes(status) ? { reason: 'elsewhere' } : problemIn(link.permit, { status, headers: {} }, said));
    }
    learned.areOllama.add(link.permit.address);
  }

  private async lookAtOllama(path: string, body?: string): Promise<{ status: number; body: unknown }> {
    try {
      const answer = await this.look((signal) => this.toOllama(path, body ? { method: 'POST', body } : {}, signal));
      this.turn.onSeen?.(true);
      return answer;
    } catch (error) {
      this.checkStop();
      // Nothing was asked yet, so whoever says nothing is away.
      const problem = problemOf(error, this.turn.link.permit, false);
      this.turn.onSeen?.(problem.reason !== 'away');
      throw new Trouble(problem.reason === 'broke-off' ? { reason: 'away' } : problem);
    }
  }

  /** Loads the model apart from the question, because only so the app knows what the owner waits for. */
  private async loadModel(): Promise<void> {
    const { limits, link } = this.turn;
    const { body: list } = await this.lookAtOllama('/api/ps');
    this.isInMemory = isLoaded(list, this.model, this.ai.settings.context);
    if (this.isInMemory) return;
    this.setStage('loading');
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(limits.loadMs)]);
    try {
      const response = await this.toOllama('/api/chat', { method: 'POST', body: loadingBody(this.ai, this.model, this.answerTokens) }, signal);
      const said = await readText(response, MAX_ERROR_BYTES);
      if (response.status !== 200) throw new Trouble(problemIn(link.permit, response, said));
      this.isInMemory = true;
    } catch (error) {
      this.checkStop();
      if (signal.aborted) throw new Trouble({ reason: 'slow-load' });
      throw new Trouble(problemOf(error, link.permit, false));
    }
  }

  /** llama.cpp says to the token how long a question is, so that the answer keeps its room. */
  private async countWhereItCan(form: Form): Promise<void> {
    const { quality, learned, link } = this.turn;
    const { choice, settings } = this.ai;
    const { address } = link.permit;
    const most = settings.context - this.answerTokens;
    // Far from the limit nobody has to know it exactly.
    if (choice !== 'llama-cpp' || learned.cannotCount.has(address) || this.expected * 3 < most) return;
    for (let tries = 0; tries <= MOST_SHORTER; tries += 1) {
      const body = chatBody(this.ai, quality, this.question, this.answerTokens, form);
      const { status, body: said } = await this.look((signal) =>
        this.send('/chat/completions/input_tokens', { method: 'POST', body }, signal),
      ).catch(() => ({ status: 0, body: null }));
      this.checkStop();
      const count = (said as { input_tokens?: unknown } | null)?.input_tokens;
      if (status !== 200 || typeof count !== 'number') {
        if (status === 404 || status === 200) learned.cannotCount.add(address);
        return;
      }
      this.exact = count;
      if (count <= most || !this.takeShorter(this.ours * Math.max(0.3, Math.min(SHORTER, most / count)))) return;
    }
  }

  // --- The end ---

  private spent(then: string): ErrorEvent {
    const why = this.turn.meter.isAssumed ? ` It counts high, because the price of ${this.ai.name} is not known. Enter it on your Mac.` : '';
    return problemEvent(ERROR_CODES.BUDGET_EXCEEDED, `Your spending limit is reached, ${then}.${why}`);
  }

  private tellCost(): void {
    const { meter } = this.turn;
    if (this.ai.place !== 'company' || meter.costUsd === this.toldUsd) return;
    this.toldUsd = meter.costUsd;
    this.emit({ type: 'usage', usage: meter.usage() });
  }

  private finish(): void {
    const { meter, needsWhole = false } = this.turn;
    const { thinking, ending, counted } = this.reader;
    const text = withoutMarks(this.reader.text, this.texts.prompt);
    const { name, place } = this.ai;
    if (counted.input) this.learn(counted.input, place !== 'company' && !refusesItself(this.ai));
    this.turn.onTimed?.(this.timing());
    // Spaces without width are no answer either.
    if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text)) throw new Stopped(this.withoutAnswer(ending!, thinking !== ''));
    const kept = ending === 'length' ? withoutCircle(text, this.texts.prompt) : null;
    const reply = { text: kept ?? text, stopReason: ending!, closed: true };
    const { error, note: end = '' } = howReplyEnded(name, reply, needsWhole ? { jsonSchema: {} } : {}, { maxOutputTokens: 0 });
    if (error) throw new Stopped({ ...error, retryable: false });
    const note = kept === null ? end : end.replace(/_.*_$/, `_From here on ${name} only repeated itself, so that is left out._`);
    if (note) this.emit({ type: 'text_delta', text: note });
    this.tellCost();
    this.emit({
      type: 'done',
      fullText: reply.text + note,
      thinking,
      durationMs: Date.now() - this.readsSince,
      ...(this.firstTextAt === null ? {} : { ttftMs: this.firstTextAt - this.readsSince }),
      usage: meter.usage(),
    });
  }

  /** By the server's own clock, and otherwise by ours. */
  private timing(): Timing {
    const { timing, text, thinking, counted } = this.reader;
    if (timing) return timing;
    const first = this.firstWordAt ?? Date.now();
    return {
      read: counted.input ?? this.expected,
      readMs: Math.max(1, first - this.readsSince),
      written: counted.output === undefined ? tokensOf(thinking + text) : counted.output + (counted.thinking ?? 0),
      writeMs: Math.max(1, Date.now() - first),
    };
  }

  private withoutAnswer(ending: string, hasThought: boolean): ErrorEvent {
    const { name, settings } = this.ai;
    const { quality } = this.turn;
    if (ending === 'length' && hasThought) {
      const then = quality === 'deep' && settings.thinks !== 'no' ? 'Choose Fast, or ask for less.' : 'Ask for less, or choose another model on your Mac.';
      return problemEvent(ERROR_CODES.MODEL_NO_ANSWER, `It thought until its room was used up. ${then}`);
    }
    if (ending === 'content_filter') return problemEvent(ERROR_CODES.MODEL_NO_ANSWER, `${name} refused to answer this.`);
    return problemEvent(ERROR_CODES.MODEL_NO_ANSWER, `${name} gave no answer.`);
  }

  private fail(error: unknown): void {
    const { link, room } = this.turn;
    const reason: unknown = this.stop.signal.aborted ? this.stop.signal.reason : error;
    // Whatever went wrong, what was asked may have to be paid.
    this.tellCost();
    if (reason instanceof Stopped) return this.emit(reason.event);
    const problem = problemOf(reason, link.permit, false);
    const { ai, permit } = link;
    this.emit(wordsFor(problem, ai, { model: this.model, room, hasKey: Boolean(permit.key) }));
  }
}

/** Whether Ollama has this model in memory with exactly this context. Another size means loading it again. */
function isLoaded(list: unknown, model: string, context: number): boolean {
  const models = (list as { models?: unknown } | null)?.models;
  const plain = (name: unknown): string => String(name).toLowerCase().replace(/:latest$/, '');
  return (
    Array.isArray(models) &&
    models.some((one: { name?: unknown; model?: unknown; context_length?: unknown } | null) =>
      Boolean(one) && [one!.name, one!.model].some((name) => plain(name) === plain(model)) && one!.context_length === context)
  );
}

/** Asks, and tells what happens. Whoever stops listening stops the answer. */
export const askWith = (turn: Turn): AsyncGenerator<AdapterEvent, void, void> => {
  let asking: Asking | undefined;
  return toldBy(
    (emit) => (asking = new Asking(turn, emit)).run(),
    () => asking?.end(),
  );
};

