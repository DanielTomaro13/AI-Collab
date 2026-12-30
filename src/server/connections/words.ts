import { sayNews } from '../../shared/connection-words.js';
import { leadsHere } from './safe-fetch.js';
import { isOpen } from './store.js';
import type { ConnectionRecord, ConnectionTool } from './types.js';

/* The state of a connection in words for the owner on this Mac: on the page, in the Terminal and in the doctor. */

export const count = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`;

export interface State {
  words: string;
  /** `look`: the owner has something to do. */
  tone: 'good' | 'look' | 'bad' | 'off';
}

const PROBLEMS: Record<string, State> = {
  not_finished: { words: 'Not finished yet', tone: 'look' },
  sign_in: { words: 'Needs your sign-in or key again', tone: 'look' },
  away: { words: 'Could not be reached the last time', tone: 'bad' },
  refused: { words: 'Did not let the app in the last time', tone: 'bad' },
  old_form: { words: 'Speaks a form that this app does not know', tone: 'bad' },
  no_sandbox: { words: 'Programs need the protection of macOS, and it does not work here', tone: 'bad' },
};

/** The owner has not been through all the steps yet, so no agent can use it. */
export const isUnfinished = ({ problem }: Pick<ConnectionRecord, 'problem'>): boolean => problem?.kind === 'not_finished';

export function stateOf({ isOn, problem, tools }: Pick<ConnectionRecord, 'isOn' | 'problem' | 'tools'>): State {
  if (isUnfinished({ problem })) return PROBLEMS.not_finished!;
  if (!isOn) return { words: 'Switched off', tone: 'off' };
  if (problem) return PROBLEMS[problem.kind]!;
  return newsIn(tools).length > 0 ? { words: 'Something changed', tone: 'look' } : { words: 'Ready', tone: 'good' };
}

export const newsIn = (tools: readonly ConnectionTool[]): ConnectionTool[] => tools.filter((tool) => tool.news);

/** "9 of 14 tools on, 5 run without asking" */
export function toolsInWords(tools: readonly ConnectionTool[]): string {
  if (tools.length === 0) return 'No tools';
  const on = tools.filter(isOpen);
  const free = on.filter(({ rule }) => rule === 'free').length;
  const words = on.length === tools.length ? `${count(on.length, 'tool')} on` : `${on.length} of ${count(tools.length, 'tool')} on`;
  if (free === 0) return words;
  return `${words}, ${free === on.length ? 'all' : free} ${free === 1 && on.length > 1 ? 'runs' : 'run'} without asking`;
}

export const newsInWords = ({ name, tools }: Pick<ConnectionRecord, 'name' | 'tools'>): string | null => sayNews(name, tools);

/** The host that gets the key at every call, or what runs on this Mac. */
export function placeInWords({ target }: Pick<ConnectionRecord, 'target'>): string {
  if (!('url' in target)) return `${target.package} ${target.version}`;
  const { host } = new URL(target.url);
  return leadsHere(target.url) ? `On this Mac, at ${host}` : host;
}
