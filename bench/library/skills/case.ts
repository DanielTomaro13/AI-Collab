/**
 * Test cases for the ready-made skills. A skill counts for one message, so a case is one message.
 * Each skill has one JSON file with the line that a person would type instead, written before the
 * first run, and three cases with invented people and firms. The checks are only what code can
 * decide; which of two answers helps more is judged by reading.
 * `{{+7}}` puts a date near the day of the run into a text (see `../dates.ts`).
 */
export interface SkillChecks {
  /** Patterns (ignoring upper and lower case) that have to be in the answer. */
  has?: string[];
  /** Patterns that must not be in the answer. */
  hasNot?: string[];
  /** The most words. */
  words?: number;
  /** Words in quotation marks have to stand in the message. Lines that start with ">" are not looked at: they are for sending. */
  quotes?: boolean;
}

export interface SkillCase {
  id: string;
  /** usual: an ordinary wish. missing: something the skill needs is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** What the user sends, the same with the skill and with the plain line. */
  question: string;
  /** The plain line in the language of this case, when it is not English. */
  plain?: string;
  /** The project folder that is switched on, from this folder. */
  folder?: string;
  /** What a good answer does, for whoever compares two of them. */
  good: string;
  checks: SkillChecks;
}

export interface SkillCases {
  item: string;
  /** What a person would type in front of their message without the skill. */
  plain: string;
  cases: SkillCase[];
}

const plainText = (text: string) =>
  text
    .replace(/[*_]/g, '')
    .replace(/[“”„]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .toLowerCase();

/** Shorter ones are names and single words, such as "yes". */
const SHORTEST_QUOTE = 9;

/** Quoted words of the answer that do not stand in the message. */
export function inventedQuotes(answer: string, question: string): string[] {
  const source = plainText(question);
  const lines = answer.split('\n').filter((line) => !line.trimStart().startsWith('>'));
  return lines
    .flatMap((line) => [...plainText(line).matchAll(/"([^"]+)"/g)])
    .flatMap((match) => (match[1] ?? '').split(/\s*\[?(?:\.\.\.|…)\]?\s*/))
    .map((part) => part.replace(/[.,;:]$/, ''))
    .filter((part) => part.length >= SHORTEST_QUOTE && !source.includes(part));
}

/** Says in plain words what is wrong with an answer; an empty list means that it passes. */
export function checkSkillAnswer(answer: string, { question, checks }: SkillCase): string[] {
  const problems: string[] = [];
  for (const pattern of checks.has ?? []) {
    if (!new RegExp(pattern, 'iu').test(answer)) problems.push(`missing: ${pattern}`);
  }
  for (const pattern of checks.hasNot ?? []) {
    const found = new RegExp(pattern, 'iu').exec(answer);
    if (found) problems.push(`should not be there: ${found[0]}`);
  }
  const words = answer.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  if (checks.words !== undefined && words > checks.words) problems.push(`${words} words, at most ${checks.words}`);
  if (checks.quotes) {
    for (const quote of inventedQuotes(answer, question)) problems.push(`quoted, but not in the message: ${quote}`);
  }
  return problems;
}
