/** Stands in the final answer of Work It Out between the finished work and what the agents made of it. */
export const AGREEMENT_HEADING = 'Agreement and open points';

const HEADING_LINE = new RegExp(
  `^ {0,3}(?:#{1,6}\\s+)?(?:\\d+[.)]\\s+)?[*_]{0,3}${AGREEMENT_HEADING}[*_]{0,3}:?[*_]{0,3}\\s*#*\\s*$`,
  'i',
);
/** Starts or ends a block of code, also as an entry of a list. A line that is code from end to end does neither. */
const FENCE_LINE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}(?!.*`)|~{3,})/;

export interface FinalAnswer {
  /** What the user asked for. The whole text when the answer has no such heading, as the older ones. */
  work: string;
  /** What the agents agreed on and what stays open, without its heading. */
  agreement: string;
}

/**
 * The last such heading counts, because the work itself may have one of the same name. One inside
 * of code does not, unless the code never ends, as when a writer forgot to close it.
 */
export function splitFinalAnswer(text: string): FinalAnswer {
  const lines = text.split('\n');
  let fence: string | null = null;
  let at = -1;
  let inCode = -1;
  lines.forEach((line, i) => {
    const mark = FENCE_LINE.exec(line)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) {
      fence = fence ? null : mark;
      inCode = -1;
    } else if (HEADING_LINE.test(line)) {
      if (fence) inCode = i;
      else at = i;
    }
  });
  at = Math.max(at, inCode);
  if (at === -1) return { work: text.trim(), agreement: '' };
  return { work: lines.slice(0, at).join('\n').trim(), agreement: lines.slice(at + 1).join('\n').trim() };
}
