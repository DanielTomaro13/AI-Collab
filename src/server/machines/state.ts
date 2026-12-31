import { MACHINE_LIMITS, type MachineStep } from '../../shared/machines.js';
import { promptName } from '../../shared/wording.js';
import { showHidden } from '../changes/lines.js';
import { fenceTaggedBlock, WORKSPACE_STATE_TAG } from '../orchestrator/prompts.js';
import { filesIn, type FileInMachine } from './files-back.js';
import { FROM_YOU, type PutIn } from './into.js';
import { LineEnded, type MachineLine } from './line.js';
import { RESULTS } from './made.js';
import type { SentFile } from './store.js';

/**
 * How things stand in a workspace before an answer begins, so that the next AI and a second try know what is there. Most of
 * it comes out of the machine. It goes to the AI as data between marks, and never as words of the app.
 */

export interface State {
  /** This conversation had another one before, and everything in that is gone. */
  isEmptyAgain: boolean;
  /** What came with the message that is answered now. */
  sent: string[];
  notIn: string[];
  /** Null: nobody could look. */
  fromYou: FileInMachine[] | null;
  results: FileInMachine[] | null;
  /** The newest first. */
  steps: MachineStep[];
}

const STEPS = 5;
const LOOK_MS = 10_000;
const KB = 1024;

export const sizeWords = (bytes: number): string =>
  bytes >= KB ** 2 ? `${(bytes / KB ** 2).toFixed(bytes < 10 * KB ** 2 ? 1 : 0)} MB` : `${Math.max(1, Math.round(bytes / KB))} KB`;

const shortened = (text: string, chars: number): string => {
  const line = [...showHidden(text).replace(/\s+/g, ' ').trim()];
  return line.length <= chars ? line.join('') : `${line.slice(0, chars - 1).join('')}…`;
};

/** As many as there is room for, and how many more there are. */
function listed(names: readonly string[], room: number): string {
  const shown: string[] = [];
  for (const name of names) {
    const next = shortened(name, 120);
    if (shown.length > 0 && shown.join(', ').length + next.length > room) break;
    shown.push(next);
  }
  const more = names.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const endOf = ({ state, exitCode }: MachineStep): string =>
  state === 'done' ? 'ended well' : state === 'failed' ? (exitCode === null ? 'did not work' : `ended with ${exitCode}`) : state === 'stopped' ? 'was stopped' : 'nobody saw its end';

/** Fenced, or nothing where there is nothing to say. */
export function describeState({ isEmptyAgain, sent, notIn, fromYou, results, steps }: State): string {
  const sized = (files: readonly FileInMachine[]): string[] =>
    files.toSorted((a, b) => b.changedAt - a.changedAt).map(({ path, bytes }) => `${path} (${sizeWords(bytes)})`);
  const others = fromYou?.filter(({ path }) => !sent.includes(path)) ?? [];
  const lines = [
    isEmptyAgain ? 'This computer is new. What was made here before is gone.' : '',
    sent.length > 0 ? `Sent with this message, in ${FROM_YOU}: ${listed(sent, 500)}` : '',
    notIn.length > 0 ? `Sent, but it could not be put in: ${listed(notIn, 150)}` : '',
    others.length > 0 ? `${sent.length > 0 ? 'Also in' : 'In'} ${FROM_YOU}: ${listed(sized(others), 150)}` : '',
    results && results.length > 0 ? `In ${RESULTS}: ${listed(sized(results), 200)}` : '',
    steps.length > 0 ? 'The last commands, the newest first:' : '',
    ...steps.slice(0, STEPS).map((step) => `- ${promptName(step.agent)}: ${shortened(step.command, 70)} (${endOf(step)})`),
  ].filter(Boolean);
  if (lines.length === 0) return '';
  return fenceTaggedBlock(WORKSPACE_STATE_TAG, shortenedAll(lines));
}

/** The limit counts for everything together, so what stands last goes first. */
function shortenedAll(lines: readonly string[]): string {
  const kept: string[] = [];
  for (const line of lines) {
    if ([...kept, line].join('\n').length > MACHINE_LIMITS.stateChars) break;
    kept.push(line);
  }
  return kept.join('\n');
}

/** Rejects only when the line is over or nobody waits any more. */
async function look(line: MachineLine, folder: string, signal: AbortSignal): Promise<FileInMachine[] | null> {
  try {
    return (await filesIn(line, folder, { signal, limitMs: LOOK_MS })).files;
  } catch (error) {
    if (signal.aborted || line.ended || !(error instanceof LineEnded)) throw error;
    return null;
  }
}

export async function stateOf(
  line: MachineLine,
  o: { isEmptyAgain: boolean; sentNow: readonly SentFile[]; put: PutIn; steps: MachineStep[]; signal: AbortSignal },
): Promise<string> {
  const { isEmptyAgain, sentNow, put, steps, signal } = o;
  return describeState({
    isEmptyAgain,
    sent: sentNow.flatMap(({ id }) => put.names.get(id) ?? []),
    notIn: put.leftOut.map(({ file }) => file.name),
    fromYou: await look(line, FROM_YOU, signal),
    results: await look(line, RESULTS, signal),
    steps,
  });
}
