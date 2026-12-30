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

/** "Notion changed 1 tool and has 2 new ones. They are off until you have looked at them." */
export function newsInWords({ name, tools }: Pick<ConnectionRecord, 'name' | 'tools'>): string | null {
  const news = newsIn(tools);
  const of = (kind: ConnectionTool['news']): number => news.filter((tool) => tool.news === kind).length;
  const [changed, fresh, gone] = [of('changed'), of('new'), of('gone')];
  if (news.length === 0) return null;
  const parts = [
    ...(changed ? [`changed ${count(changed, 'tool')}`] : []),
    ...(fresh ? [`has ${count(fresh, 'new tool')}`] : []),
    ...(gone ? [`no longer has ${count(gone, 'tool')}`] : []),
  ];
  const what = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  const waiting = changed + fresh;
  if (waiting === 0) return `${name} ${what}.`;
  return `${name} ${what}. ${waiting === 1 ? 'It is off until you have looked at it.' : 'They are off until you have looked at them.'}`;
}

/** The host that gets the key at every call, or what runs on this Mac. */
export function placeInWords({ target }: Pick<ConnectionRecord, 'target'>): string {
  return 'url' in target ? new URL(target.url).host : `${target.package} ${target.version}`;
}
