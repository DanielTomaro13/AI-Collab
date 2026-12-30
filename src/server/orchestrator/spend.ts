import { getUtcDayString, type Repository } from '../db/repo.js';
import { isBuiltIn, type AdapterEvent, type BuiltInId, type ProviderId, type TokenUsage } from '../../shared/types.js';

/**
 * US dollars per million tokens [input, output], December 2026, from LiteLLM's public price list and,
 * for Claude, Anthropic's own.
 * The APIs report tokens, not a price, and the spending caps need one. A model that is not listed
 * counts at the `other` price, which is high on purpose: a cap should trip early rather than late.
 */
const API_PRICES: Partial<
  Record<BuiltInId, { models: ReadonlyArray<readonly [RegExp, number, number]>; other: readonly [number, number] }>
> = {
  claude: {
    models: [
      // The higher of its two prices, which counts for prompts above 100,000 tokens.
      [/haiku-5/, 0.5, 2.5],
      [/haiku/, 1, 5],
      [/sonnet-5/, 2, 10],
      [/sonnet/, 3, 15],
      [/opus-5-[56]/, 4, 20],
      [/opus-(?:5|4-[5-8])/, 5, 25],
    ],
    other: [15, 75],
  },
  antigravity: {
    models: [[/^gemini-2\.5-flash/, 0.3, 2.5], [/^gemini-2\.5-pro/, 1.25, 10], [/flash|hydrogen/, 1.5, 9]],
    other: [4, 20],
  },
  grok: { models: [[/^grok-4\.[5-7]/, 2, 6]], other: [3, 15] },
};

function apiCostUsd(provider: ProviderId, model: string, usage: TokenUsage): number {
  if (usage.costUsd !== undefined) return usage.costUsd;
  const prices = isBuiltIn(provider) ? API_PRICES[provider] : undefined;
  if (!prices) return 0;
  const listed = prices.models.find(([name]) => name.test(model.toLowerCase()));
  const [input, output] = listed ? [listed[1], listed[2]] : prices.other;
  const written = (usage.outputTokens ?? 0) + (usage.thinkingTokens ?? 0);
  return ((usage.inputTokens ?? 0) * input + written * output) / 1e6;
}

/**
 * What one turn costs in money. A subscription turn costs nothing: the price its CLI reports is an
 * estimate of what the same tokens would cost through the API. The registry can switch to the API
 * while a turn is running, so only the events say which one answered.
 */
export class TurnBill {
  /** The model of a paid API or of a linked AI that is answering now, or null while a subscription answers. */
  private model: string | null = null;
  private usage: TokenUsage = {};
  /** Paid attempts of this turn that have ended. */
  private earlierUsd: number | null = null;

  constructor(private readonly provider: ProviderId) {}

  add(event: AdapterEvent): void {
    if (event.type === 'init') {
      this.earlierUsd = this.paidUsd;
      this.model = event.transport === 'api' || event.transport === 'linked' ? event.model : null;
      this.usage = {};
    } else if (event.type === 'usage' || event.type === 'done') {
      this.usage = { ...this.usage, ...event.usage };
    }
  }

  /** Null when only a subscription was used. An own computer says no price, so it comes to 0. */
  get paidUsd(): number | null {
    if (this.model === null) return this.earlierUsd;
    return (this.earlierUsd ?? 0) + apiCostUsd(this.provider, this.model, this.usage);
  }
}

/** So often the cost of an answer that is being written is counted, in milliseconds. */
const COUNT_EVERY_MS = 10_000;

/**
 * Counts what a linked company costs already while it writes, because after a crash nobody would. `close` corrects it by
 * what the whole answer costs. All of it belongs to the day on which it began to cost something.
 */
export class SpendSoFar {
  private countedUsd = 0;
  private countedAt = -Infinity;
  private day = '';

  constructor(private readonly repo: Pick<Repository, 'addSpend' | 'takeBackSpend' | 'db'>) {}

  /** `paidUsd`: all of it up to now, and not only what is new. */
  add(paidUsd: number | null): void {
    if (Date.now() - this.countedAt < COUNT_EVERY_MS || this.repo.db.isClosed) return;
    this.countedAt = Date.now();
    try {
      this.count(paidUsd ?? 0);
    } catch {
      // It must not cost the answer. The next time counts this as well.
    }
  }

  close(paidUsd: number | null): void {
    this.count(paidUsd ?? 0);
  }

  private count(allUsd: number): void {
    if (!Number.isFinite(allUsd) || allUsd < 0 || allUsd === this.countedUsd) return;
    this.day ||= getUtcDayString();
    if (allUsd > this.countedUsd) this.repo.addSpend(allUsd - this.countedUsd, this.day);
    else this.repo.takeBackSpend(this.countedUsd - allUsd, this.day);
    this.countedUsd = allUsd;
  }
}
