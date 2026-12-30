import type { QualityTier, TokenUsage } from '../../shared/types.js';
import { weightOf } from './fit.js';
import { ADDRESS_BUTTONS, KNOWN_AIS, OTHER_ADDRESS } from './known-ais.js';
import type { Counted } from './stream.js';
import type { LinkedAi, Price } from './types.js';

/** What an unknown price counts as, in dollars per million tokens: the highest that the app knows. */
const NOT_KNOWN: Price = { in: 15, out: 75 };

type Payee = Pick<LinkedAi, 'place' | 'settings'>;

/** Null: it costs nothing. `isAssumed`: the price is not known, so the limits count it high and nobody sees a sum. */
export function priceFor({ place, settings }: Payee, quality: QualityTier): (Price & { isAssumed: boolean }) | null {
  if (place !== 'company') return null;
  const price = settings.price?.[quality];
  return price ? { ...price, isAssumed: false } : { ...NOT_KNOWN, isAssumed: true };
}

/** None of its answers costs anything: it runs at home, or its price is known to be 0. */
export const isFree = (ai: Payee): boolean =>
  (['fast', 'deep'] as const).map((quality) => priceFor(ai, quality)).every((price) => !price || (!price.isAssumed && price.in + price.out === 0));

/** Why nobody asks it where nothing may be spent: no company is asked there, also not one that is free by now. */
export const whyNoCompany = (ai: Payee | null): 'paid' | 'company' => (ai && isFree(ai) ? 'company' : 'paid');

const hostOf = (address: string): string => (URL.canParse(address) ? new URL(address).hostname : '');
const KNOWN_HOSTS = new Set([...KNOWN_AIS.filter((one) => !one.isHome), ...ADDRESS_BUTTONS].map(({ address = '' }) => hostOf(address)));

/** Whoever types an address himself can meet a server that says it used nothing. */
const isTrusted = ({ choice, address }: Pick<LinkedAi, 'choice' | 'address'>): boolean =>
  KNOWN_AIS.some((one) => one.key === choice && !one.isHome && one.key !== OTHER_ADDRESS) || KNOWN_HOSTS.has(hostOf(address ?? ''));

/** One request, as far as it can cost something. */
interface Attempt {
  /** The app's own count of the question. */
  question: number;
  written: number;
  counted: Counted;
}

/**
 * What the answer of one turn costs, also while it is being written, when it is stopped and when it breaks off. Several
 * requests for one turn are added up. For own computers it only keeps the numbers of tokens.
 */
export class Meter {
  private readonly price: (Price & { isAssumed: boolean }) | null;
  /** It is known, so what it says that it counted is believed. */
  readonly isTrusted: boolean;
  private readonly believesCost: boolean;
  private earlierUsd = 0;
  private now: Attempt | null = null;

  constructor(
    ai: Pick<LinkedAi, 'place' | 'settings' | 'choice' | 'address'>,
    quality: QualityTier,
    /** Dollars. Undefined: there is no limit. At 0 nothing may be spent. */
    private readonly limitUsd?: number,
  ) {
    this.price = priceFor(ai, quality);
    this.isTrusted = isTrusted(ai);
    this.believesCost = ai.choice === 'openrouter';
  }

  /** From here on this request may cost something: the other side answered with 200, or was lost after it had read. */
  begin(question: number): void {
    this.end();
    this.now = { question, written: 0, counted: {} };
  }

  wrote(text: string): void {
    if (this.now) this.now.written += weightOf(text);
  }

  counted(counted: Counted): void {
    if (this.now) this.now.counted = counted;
  }

  /** This request is over, and another one may follow. */
  private end(): void {
    this.earlierUsd = this.costUsd;
    this.now = null;
  }

  /** 0 for own computers. */
  get costUsd(): number {
    return this.earlierUsd + (this.now ? this.costOf(this.now) : 0);
  }

  private costOf({ question, written, counted }: Attempt): number {
    if (!this.price) return 0;
    if (this.believesCost && counted.costUsd) return counted.costUsd;
    const input = this.believed(counted.input, question);
    const output = counted.output === undefined ? undefined : counted.output + (counted.thinking ?? 0);
    return (input * this.price.in + this.believed(output, written) * this.price.out) / 1e6;
  }

  private believed(theirs: number | undefined, ours: number): number {
    if (theirs === undefined) return ours;
    return this.isTrusted ? theirs : Math.max(theirs, ours / 2);
  }

  /** Whether the limit is reached, or would be with a question of so many tokens. */
  isSpent(question = 0): boolean {
    if (!this.price || this.limitUsd === undefined || this.price.in + this.price.out === 0) return false;
    return this.costUsd + (question * this.price.in) / 1e6 >= this.limitUsd;
  }

  get isAssumed(): boolean {
    return this.price?.isAssumed === true;
  }

  /** For the events of the adapter. */
  usage(): TokenUsage {
    const { input, output, thinking, cached } = this.now?.counted ?? {};
    return {
      ...(input === undefined ? {} : { inputTokens: input }),
      ...(output === undefined ? {} : { outputTokens: output }),
      ...(thinking ? { thinkingTokens: thinking } : {}),
      ...(cached ? { cachedTokens: cached } : {}),
      ...(this.price ? { costUsd: this.costUsd } : {}),
      ...(this.isAssumed ? { costIsAssumed: true } : {}),
    };
  }
}
