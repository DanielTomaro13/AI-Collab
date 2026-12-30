import type { LibraryKind } from '../../src/shared/library.js';
import type { BenchSettingsRecord } from '../report.js';
import type { LibraryCase, Way } from './cases.js';
import type { Result, Verdict } from './judge.js';
import type { Reply } from './play.js';

export interface PlayedWay extends Reply {
  way: Way;
  /** What the checks in code found. Null when there is no whole answer. */
  problems: string[] | null;
}

export interface Comparison {
  against: Exclude<Way, 'ours'>;
  verdicts: Verdict[];
  /** Null when there was no pair, or the judge gave no verdict. */
  result: Result | null;
  clear: boolean;
  problem: string | null;
}

export interface CaseResult extends Pick<LibraryCase, 'id' | 'kind' | 'day' | 'messages' | 'task' | 'good'> {
  item: string;
  itemKind: LibraryKind;
  title: string;
  /** What a person would type besides the message when there is no library. */
  plainLine: string;
  /** Paths in the project folder that was handed along. */
  files: string[];
  ways: PlayedWay[];
  comparisons: Comparison[];
  /** Why the case was not played. */
  skipped: string | null;
}

export interface LibrarySettings extends Pick<
  BenchSettingsRecord,
  'providers' | 'quality' | 'concurrency' | 'timeoutSeconds' | 'serverCommit' | 'serverModified'
> {
  suites: ['library'];
  items: string[];
  small: boolean;
  /** Who answered for one agent alone, and who compared. */
  agent: string;
  judge: string;
}

export interface LibraryResults {
  version: 1;
  mock: boolean;
  interrupted: boolean;
  startedAt: string;
  finishedAt: string;
  settings: LibrarySettings;
  /** What compared the answers, by the names that came with them. */
  judgeModels: string[];
  callEstimate: { usual: number; max: number };
  cases: CaseResult[];
}

export interface Tally {
  win: number;
  tie: number;
  loss: number;
  /** Wins that a person would notice. */
  clear: number;
  /** Cases without a verdict. */
  open: number;
}

export interface ItemScore {
  item: string;
  itemKind: LibraryKind;
  title: string;
  cases: number;
  /** Cases in which the item passed all checks in code. */
  checked: number;
  plain: Tally;
  allInOne: Tally | null;
  /** Null while something is missing for a judgement. */
  goodEnough: boolean | null;
}

/** An item has to win this many cases, because one that only ties does no more than a plain question. */
const LEAST_WINS = 2;
/** One case in so many may be lost. */
const ONE_LOSS_IN = 5;

function tally(cases: readonly CaseResult[], against: Comparison['against']): Tally {
  const found = cases.map((one) => one.comparisons.find((comparison) => comparison.against === against));
  const count = (result: Result): number => found.filter((comparison) => comparison?.result === result).length;
  return {
    win: count('win'),
    tie: count('tie'),
    loss: count('loss'),
    clear: found.filter((comparison) => comparison?.result === 'win' && comparison.clear).length,
    open: found.filter((comparison) => !comparison?.result).length,
  };
}

/** Wins often enough and hardly ever loses against a plain line; a workflow also beats one agent with all its steps. */
export function scoreItems(results: readonly CaseResult[]): ItemScore[] {
  return [...new Set(results.map(({ item }) => item))].map((item) => {
    const cases = results.filter((one) => one.item === item);
    const { itemKind, title } = cases[0]!;
    const plain = tally(cases, 'plain');
    const allInOne = itemKind === 'workflow' ? tally(cases, 'all-in-one') : null;
    const checked = cases.filter(({ ways }) => ways.find(({ way }) => way === 'ours')?.problems?.length === 0).length;
    const isWhole = plain.open === 0 && !allInOne?.open;
    const passes =
      checked === cases.length &&
      plain.win >= LEAST_WINS &&
      plain.loss * ONE_LOSS_IN <= cases.length &&
      (!allInOne || allInOne.win > allInOne.loss);
    return { item, itemKind, title, cases: cases.length, checked, plain, allInOne, goodEnough: isWhole ? passes : null };
  });
}
