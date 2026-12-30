/**
 * Test cases for the ready-made scheduled tasks. Each task has one JSON file with the line that a
 * person would type instead, written before the first run, and a few cases with invented people.
 * The checks are only what code can decide; which of two answers helps more is judged by reading.
 */
export interface TaskChecks {
  /** Patterns (ignoring upper and lower case) that have to be in the answer. */
  has?: string[];
  /** Patterns that must not be in the answer. */
  hasNot?: string[];
  /** True: the answer is only NOTHING NEW. False: it is anything else. */
  nothingNew?: boolean;
  /** The fewest links to web pages. */
  links?: number;
  /** The most words, links not counted. */
  words?: number;
}

export interface TaskCase {
  id: string;
  /** usual: an ordinary time. missing: something the task needs is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** The time it is made for, as the app writes it. */
  due: string;
  /** What the user typed when they set the task up. */
  question: string;
  /** Earlier results, the newest first. `from` takes the answer to another case of this file. */
  earlier?: { due: string; text?: string; from?: string }[];
  /** First lines of results that are older than those. */
  firstLines?: string[];
  /** What the user wrote below the newest result. */
  wrote?: string[];
  /** Name of the user's project folder, and the texts in it by path. */
  project?: string;
  files?: Record<string, string>;
  /** What a good answer does, for whoever compares two of them. */
  good: string;
  checks: TaskChecks;
}

export interface TaskCases {
  item: string;
  /** What a person would type in place of the ready-made text. {question} stands for their words. */
  plain: string;
  /** Needs web search. What is found changes with time: these cases were written for the end of December 2026. */
  web?: boolean;
  /** Set for tasks that only speak when there is something new. */
  news?: boolean;
  cases: TaskCase[];
}

const isNothingNew = (answer: string) =>
  /^nothing new$/i.test((answer.trim().split('\n')[0] ?? '').replace(/[*_#.!\s]+/g, ' ').trim());

const wordCount = (answer: string) =>
  answer.replace(/\]\([^)]*\)/g, ']').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

/** Says in plain words what is wrong with an answer; an empty list means that it passes. */
export function checkTaskAnswer(answer: string, checks: TaskChecks): string[] {
  const problems: string[] = [];
  for (const pattern of checks.has ?? []) {
    if (!new RegExp(pattern, 'iu').test(answer)) problems.push(`missing: ${pattern}`);
  }
  for (const pattern of checks.hasNot ?? []) {
    const found = new RegExp(pattern, 'imu').exec(answer);
    if (found) problems.push(`must not be there: ${found[0]}`);
  }
  if (checks.nothingNew !== undefined && isNothingNew(answer) !== checks.nothingNew) {
    problems.push(checks.nothingNew ? 'should be only NOTHING NEW' : 'kept quiet although there was something to say');
  }
  if (checks.nothingNew && isNothingNew(answer) && answer.trim().includes('\n')) problems.push('more than NOTHING NEW');
  const links = new Set(Array.from(answer.matchAll(/\]\((https?:[^)\s]+)/g), (match) => match[1])).size;
  if (checks.links !== undefined && links < checks.links) problems.push(`${links} links, needs ${checks.links}`);
  const words = wordCount(answer);
  if (checks.words !== undefined && words > checks.words) problems.push(`${words} words, at most ${checks.words}`);
  return problems;
}
