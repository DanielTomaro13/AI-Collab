/**
 * Test cases for the ready-made scheduled tasks. Each task has one JSON file with the line that a
 * person would type instead, written before the first run, and a few cases with invented people.
 * The checks are only what code can decide; which of two answers helps more is judged by reading.
 * Days count from the day of the run, and `{{+7}}` puts a date into a text (see `../dates.ts`).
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
  /** The most links that stood in the last result already. */
  oldLinks?: number;
  /** The most words, links not counted. */
  words?: number;
}

/** A result from before this one. */
export interface EarlierResult {
  /** Days from the day of the run, or a date that is the same on every run. */
  day?: number;
  date?: string;
  text?: string;
  /** Takes the answer to another case of this file. */
  from?: string;
}

export interface TaskCase {
  id: string;
  /** usual: an ordinary time. missing: something the task needs is not there. trap: easy to get wrong. */
  kind: 'usual' | 'missing' | 'trap';
  /** Days after the day of the run, for a case that goes on from another one. Missing: that day. */
  day?: number;
  /** What the user typed when they set the task up. */
  question: string;
  /** The newest first. */
  earlier?: EarlierResult[];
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
  /** The time of day it is made for. */
  at: string;
  /** Needs web search. What is found changes with time, so read these answers before you trust a check. */
  web?: boolean;
  /** Set for tasks that only speak when there is something new. */
  news?: boolean;
  cases: TaskCase[];
}

const isNothingNew = (answer: string) =>
  /^nothing new$/i.test((answer.trim().split('\n')[0] ?? '').replace(/[*_#.!\s]+/g, ' ').trim());

const wordCount = (answer: string) =>
  answer.replace(/\]\([^)]*\)/g, ']').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

const linksIn = (text: string) =>
  new Set(Array.from(text.matchAll(/\]\((https?:[^)\s]+)/g), ([, link = '']) => link));

/** Says in plain words what is wrong with an answer; an empty list means that it passes. */
export function checkTaskAnswer(answer: string, checks: TaskChecks, lastResult = ''): string[] {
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
  const links = linksIn(answer);
  if (checks.links !== undefined && links.size < checks.links) {
    problems.push(`${links.size} links, needs ${checks.links}`);
  }
  const old = [...linksIn(lastResult)].filter((link) => links.has(link)).length;
  if (checks.oldLinks !== undefined && old > checks.oldLinks) {
    problems.push(`${old} links from the last result, at most ${checks.oldLinks}`);
  }
  const words = wordCount(answer);
  if (checks.words !== undefined && words > checks.words) problems.push(`${words} words, at most ${checks.words}`);
  return problems;
}
