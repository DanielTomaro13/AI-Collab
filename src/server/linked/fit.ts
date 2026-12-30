import type { QualityTier } from '../../shared/types.js';
import type { LinkedAi } from './types.js';

/** Most tokens that own computers get, however much they take in: reading more takes too long. */
const MOST_AT_HOME = 64_000;
const MOST_ANSWER = 32_000;
/** Below this there is no room for thinking. */
const THINKS_FROM = 16_384;

/**
 * About how many tokens a text has, on the careful side: tables, Hindi and Greek have three times as many as English
 * text of the same length. What a server really counted corrects it (`countFactor`).
 */
export function tokensOf(text: string): number {
  let tokens = 0;
  for (const sign of text) {
    const code = sign.codePointAt(0)!;
    if (code > 0xffff) tokens += 3;
    else if (code > 0x7ff) tokens += 1.1;
    else if (code > 0x7f) tokens += 0.9;
    else if (/[A-Za-z ]/.test(sign)) tokens += 0.27;
    else tokens += /\d/.test(sign) ? 1 : 0.75;
  }
  return Math.ceil(tokens);
}

/** Tokens for system prompt and question together. The rest is for the answer. `most`: of the app, for companies. */
export function roomFor({ place, settings }: Pick<LinkedAi, 'place' | 'settings'>, quality: QualityTier, most: number): number {
  const { context, thinks } = settings;
  const thinking = quality === 'deep' && thinks !== 'no' && context >= THINKS_FROM;
  const answer = Math.min(MOST_ANSWER, context / (thinking ? 2 : 4));
  return Math.floor(Math.min((context - answer) * 0.9, place === 'company' ? most : MOST_AT_HOME));
}
