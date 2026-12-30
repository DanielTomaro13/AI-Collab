import type { RunCeiling } from './access.js';
import type { TurnText } from './library.js';
import type { ProviderId, RunRecord } from './types.js';

export type { RunCeiling };

/** The newest finished text of a run, which a later run reads. */
export interface ResultRef {
  runId: string;
  /** Missing: whoever of the run wrote last. */
  agentId?: ProviderId;
  title: string;
  /** Whoever reads it goes on writing this very text, so it is shortened last. */
  whole?: boolean;
}

/** What a run reads in place of the whole conversation. Its question always comes along. */
export interface RunReads {
  /** What stood in the conversation before the question. */
  conversation: boolean;
  results: ResultRef[];
  /** Texts for it that no run has written, such as what the user said about an earlier result. */
  more?: { title: string; text: string }[];
}

/**
 * What the library and the connections add to a run. It is stored with the run as
 * `configSnapshot.extras`, so a retry and a restart find it again. Without it a run is what it
 * always was.
 */
export interface RunExtras {
  /** All texts of this run, copied. Missing in `startRun`: what is chosen in the conversation now. */
  texts?: TurnText[];
  /** A run of this conversation whose stored question, with its files, is answered here as well. */
  sameQuestionAs?: string;
  reads?: RunReads;
  /** Runs whose notes from the user count here too. */
  notesFrom?: string[];
  ceiling?: RunCeiling;
  /** Nobody is there: nothing waits for a yes, and nobody has asked for an agent in person. */
  unattended?: boolean;
  /** No answer over a paid API, also not where that is an agent's usual way. */
  neverPaid?: boolean;
  /** One part of a workflow. Later questions see its question and its newest finished text only. */
  partOf?: {
    workflow: string;
    /** Counts from 1. */
    part: number;
    of: number;
    /** Of the whole workflow or task. A step has its name in `texts`. */
    title: string;
    /** Set for a scheduled task. `zone` says which day "today" is. */
    task?: { id: string; dueAt: number; zone?: string };
  };
}

export const readExtras = (run: Pick<RunRecord, 'configSnapshot'> | null | undefined): RunExtras | undefined =>
  run?.configSnapshot?.extras as RunExtras | undefined;

/**
 * A run as the devices get it. They show names only: the words themselves, which can be long and are
 * the same in every run, and the list of what was read stay on the Mac.
 */
export function runForDevices(run: RunRecord): RunRecord {
  const extras = readExtras(run);
  if (!extras?.texts && !extras?.reads) return run;
  const { reads: _reads, texts, ...rest } = extras;
  const names = texts?.map((text) => ({ ...text, text: '' }));
  return { ...run, configSnapshot: { ...run.configSnapshot, extras: { ...rest, ...(names ? { texts: names } : {}) } } };
}
