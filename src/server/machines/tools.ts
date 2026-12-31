import { z } from 'zod';
import { MACHINE_LIMITS, type MachineTool } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { JsonObject } from '../connections/types.js';
import type { JobLook, MachineLine } from './line.js';
import type { MachineFolders } from './places/types.js';

/** The tools of an AI that has a workspace. What is the same for all of them, `turn.ts` does. */

export interface StepAt {
  /** The id of the step. A command that it starts gets the same name. */
  readonly id: string;
  readonly agent: ProviderId;
  readonly line: MachineLine;
  readonly folders: MachineFolders;
  /** Nobody waits for this answer any more. */
  readonly signal: AbortSignal;
  /** The jobs that this answer has started. An AI may ask about no other. */
  readonly jobs: ReadonlySet<string>;
}

export interface StepResult {
  /** Read by the AI. */
  text: string;
  isError?: boolean;
  /** How a job stands. By this the row of the step that started it gets its end. */
  job?: { id: string; look: JobLook };
}

export interface MachineToolDef<A = never> {
  name: MachineTool;
  title: string;
  description: string;
  /** What the program of the AI is told about the arguments. */
  schema: JsonObject;
  /** It changes nothing. */
  looks: boolean;
  args: z.ZodType<A>;
  /** What stands in the list of the steps. `why` is the word of the AI. */
  shown(args: A): { why: string; command: string };
  /** Throws `Refused` and `LineEnded` as they come: the turn knows what to say. */
  run(args: A, at: StepAt): Promise<StepResult>;
}

/** Keeps the types of one tool together, and lets all of them stand in one list. */
export const tool = <A>(def: MachineToolDef<A>): MachineToolDef => def as unknown as MachineToolDef;

export const WHY = {
  type: 'string',
  description: 'A few words for the person, such as: Installing what the PDF needs',
} as const;
/** Its first line. What is too long is cut, because nothing depends on it. */
export const Why = z.string().default('').transform((text) => [...(text.split(/[\r\n]/)[0] ?? '')].slice(0, MACHINE_LIMITS.whyChars).join('').trim());
const Seconds = z.number().min(0).default(MACHINE_LIMITS.waitMs / 1_000);

const secondsOf = (ms: number): string => `${Math.max(1, Math.round(ms / 1_000))} s`;

/** How a command stands, for the AI. */
export function describeJob(id: string, look: JobLook): string {
  const { state, code, signal, ms, head, tail, isWhole, bytes, file } = look;
  const how =
    state === 'running' ? `Still running after ${secondsOf(ms)}, as job ${id}.`
      : state === 'stopped' ? `Stopped after ${secondsOf(ms)}.`
        : code === null ? `Ended by ${signal} after ${secondsOf(ms)}.` : `Ended with ${code} after ${secondsOf(ms)}.`;
  const out = isWhole ? head : `${head}\n[${bytes} bytes in all. ${file ? `The whole output is in ${file}` : 'Something was left out here'}]\n${tail}`;
  return `${how}\n${out.trim() === '' ? '(no output)' : out}`;
}

const workspaceRun = tool({
  name: 'workspace_run',
  title: 'Run a command',
  description:
    `Runs a command with bash in your workspace, as root. Waits for its end, but at most as long as "wait" says ` +
    `(${MACHINE_LIMITS.waitMs / 1_000} seconds, at most ${MACHINE_LIMITS.longestWaitMs / 1_000}). What takes longer goes on as a job.`,
  schema: {
    type: 'object',
    properties: { command: { type: 'string' }, why: WHY, wait: { type: 'number', description: 'Seconds' } },
    required: ['command', 'why'],
    additionalProperties: false,
  },
  looks: false,
  args: z.object({ command: z.string().min(1), why: Why, wait: Seconds }),
  shown: ({ why, command }) => ({ why, command }),
  async run({ command, wait }, { id, line, signal }) {
    const look = await line.run(id, command, { waitMs: wait * 1_000, signal });
    return { text: describeJob(id, look), job: { id, look } };
  },
});

export const MACHINE_TOOL_DEFS: readonly MachineToolDef[] = [workspaceRun];
