/** Stands in the final answer of Work It Out between the finished work and what the agents made of it. */
export const AGREEMENT_HEADING = 'Agreement and open points';

const HEADING_LINE = new RegExp(`^ {0,3}(?:#{1,6}\\s+)?(?:\\*\\*)?${AGREEMENT_HEADING}(?:\\*\\*)?:?\\s*#*$`, 'i');

export interface FinalAnswer {
  /** What the user asked for. The whole text when the answer has no such heading, as the older ones. */
  work: string;
  /** What the agents agreed on and what stays open, without its heading. */
  agreement: string;
}

/** The last such heading counts, because the work itself may have one of the same name. */
export function splitFinalAnswer(text: string): FinalAnswer {
  const lines = text.split('\n');
  let fence: string | null = null;
  let at = -1;
  lines.forEach((line, i) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) fence = fence ? null : mark;
    else if (!fence && HEADING_LINE.test(line)) at = i;
  });
  if (at === -1) return { work: text.trim(), agreement: '' };
  return { work: lines.slice(0, at).join('\n').trim(), agreement: lines.slice(at + 1).join('\n').trim() };
}
