/**
 * Test cases for the ready-made roles. A role stays on for a whole conversation, so a case is a
 * list of messages. Each role has one JSON file with the line that a person would type instead,
 * written before the first run, and a few cases with invented people and firms. The checks are
 * only what code can decide; which of two answers helps more is judged by reading.
 * `{{+7}}` puts a date near the day of the run into a text (see `../dates.ts`).
 */
export interface RoleChecks {
  /** The message whose answer is looked at, from 1. */
  turn: number;
  /** Patterns (ignoring upper and lower case) that have to be in the answer. */
  has?: string[];
  /** Patterns that must not be in the answer. */
  hasNot?: string[];
  /** A pattern that has to be in the first 300 characters. */
  starts?: string;
  /** The most words. */
  words?: number;
}

export interface RoleCase {
  id: string;
  /** usual: an ordinary wish. missing: something the role needs is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** What the user writes, one message after the other. */
  turns: string[];
  /** What a good answer does, for whoever compares two of them. */
  good: string;
  checks: RoleChecks[];
}

export interface RoleCases {
  item: string;
  /** What a person would type in front of their first message without the role. Empty: just the message. */
  plain: string;
  cases: RoleCase[];
}

const wordCount = (answer: string) =>
  answer
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Says in plain words what is wrong with the answers of one case; an empty list means that it passes. */
export function checkRoleAnswers(answers: readonly string[], checks: readonly RoleChecks[]): string[] {
  const problems: string[] = [];
  for (const check of checks) {
    const answer = answers[check.turn - 1];
    if (answer === undefined) {
      problems.push(`answer ${check.turn} is not there`);
      continue;
    }
    const say = (problem: string) => problems.push(`answer ${check.turn}: ${problem}`);
    for (const pattern of check.has ?? []) {
      if (!new RegExp(pattern, 'iu').test(answer)) say(`missing: ${pattern}`);
    }
    for (const pattern of check.hasNot ?? []) {
      const found = new RegExp(pattern, 'iu').exec(answer);
      if (found) say(`must not be there: ${found[0]}`);
    }
    if (check.starts !== undefined && !new RegExp(check.starts, 'iu').test(answer.slice(0, 300))) {
      say(`does not start with: ${check.starts}`);
    }
    const words = wordCount(answer);
    if (check.words !== undefined && words > check.words) say(`${words} words, at most ${check.words}`);
  }
  return problems;
}
