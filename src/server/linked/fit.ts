import type { QualityTier } from '../../shared/types.js';
import type { LinkedAi } from './types.js';

/** Most tokens that own computers get, however much they take in: reading more takes too long. */
const MOST_AT_HOME = 64_000;
/** Of an answer. A company may keep money back for the whole of it before it begins. */
const MOST_ANSWER = { home: 32_000, company: { fast: 8_000, deep: 16_000 } } as const;
/** Below this there is no room for thinking. */
const THINKS_FROM = 16_384;
/** Kept free, because the count is only an estimate. */
const FILLED = 0.9;

/** What a picture takes of the room. */
export const PICTURE_TOKENS = 1_500;

/** Such as keys, sums and pictures as text: nearly every sign is a token of its own. */
const LONG_STRING = 20;
const NO_LETTERS = { digit: 1, other: 0.75 } as const;

/**
 * About how many tokens a text has, on the careful side: tables, Hindi and Greek have three times as many as English
 * text of the same length. What a server really counted corrects it (`countFactor`).
 */
export const tokensOf = (text: string): number => Math.ceil(Number(weightOf(text).toFixed(6)));

/** The same for one of many small pieces that are added up. */
export function weightOf(text: string): number {
  let tokens = 0;
  let length = 0;
  let digits = 0;
  let inString = 0;
  const endString = (): void => {
    tokens += length >= LONG_STRING && digits > 0 ? length : inString;
    length = digits = inString = 0;
  };
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (code > 0x7f) {
      endString();
      // Two halves of a sign that is outside the first 65,536.
      tokens += code < 0x800 ? 0.9 : code >= 0xd800 && code < 0xe000 ? 1.5 : 1.1;
    } else if (code <= 0x20) {
      endString();
      tokens += code === 0x20 ? 0.27 : NO_LETTERS.other;
    } else {
      const isDigit = code >= 0x30 && code <= 0x39;
      const isLetter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
      length += 1;
      if (isDigit) digits += 1;
      inString += isDigit ? NO_LETTERS.digit : isLetter ? 0.27 : NO_LETTERS.other;
    }
  }
  endString();
  return tokens;
}

type Reader = Pick<LinkedAi, 'place' | 'settings'>;

export const thinksNow = ({ settings: { thinks, context } }: Pick<LinkedAi, 'settings'>, quality: QualityTier): boolean =>
  quality === 'deep' && thinks !== 'no' && context >= THINKS_FROM;

/** Tokens that an answer may have, with what the model thinks before it. */
export function answerFor(ai: Reader, quality: QualityTier): number {
  const most = ai.place === 'company' ? MOST_ANSWER.company[quality] : MOST_ANSWER.home;
  return Math.floor(Math.min(most, ai.settings.context / (thinksNow(ai, quality) ? 2 : 4)));
}

/**
 * Tokens for system prompt and question together, as `tokensOf` counts them. The rest is for the answer. `most`: of the
 * app, for companies.
 */
export function roomFor(ai: Reader, quality: QualityTier, most: number): number {
  const { context, countFactor } = ai.settings;
  const room = Math.min((context - answerFor(ai, quality)) * FILLED, ai.place === 'company' ? most : MOST_AT_HOME);
  return Math.floor(room / countFactor);
}

/** A shorter question says little about how a server counts. */
const LEAST_TO_LEARN = 1_000;
/** So much of what a server counted less than expected is believed at once. */
const SLOWLY = 0.25;

/**
 * How many tokens this server counts for one of `tokensOf`, after it told what it counted. Null: nothing to learn.
 * More is believed at once, or the next question does not fit. `mayCut`: this server may have read only a part of the
 * question without saying so, so a small number says nothing.
 */
export function learnedFactor(factor: number, o: { ours: number; theirs: number; mayCut: boolean }): number | null {
  if (o.ours < LEAST_TO_LEARN || o.theirs <= 0) return null;
  const now = o.theirs / o.ours;
  if (now < factor && o.mayCut) return null;
  const next = now > factor ? now : factor + (now - factor) * SLOWLY;
  // Every answer would write the row again otherwise.
  return Math.abs(next - factor) < 0.01 ? null : Number(next.toFixed(3));
}
