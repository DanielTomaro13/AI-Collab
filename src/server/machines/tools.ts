import { z } from 'zod';
import { MACHINE_LIMITS, type MachineTool } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import { bytesInOneAnswer } from '../connections/results.js';
import type { JsonObject } from '../connections/types.js';
import { Refused, type JobLook, type MachineLine } from './line.js';
import type { MachineFolders } from './places/types.js';
import type { ToldProject } from './project/types.js';
import { cut } from './store.js';
import { staysThereNote } from './told-project.js';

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
  /** The project that is in the workspace. */
  readonly project?: Pick<ToldProject, 'suggests' | 'staysThere'> | null;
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
/** For the words of the app around what is shown. */
const ROOM_FOR_WORDS = 400;
const roomFor = (agent: ProviderId): number => bytesInOneAnswer(agent) - ROOM_FOR_WORDS;

/** How a command stands, for the AI. No more of it than its program hands on, because that would cut the end off. */
export function describeJob(id: string, look: JobLook, agent: ProviderId): string {
  const { state, code, signal, ms, isWhole, bytes, file } = look;
  const how =
    state === 'running' ? `Still running after ${secondsOf(ms)}, as job ${id}.`
      : state === 'stopped' ? `Stopped after ${secondsOf(ms)}.`
        : code === null ? `Ended by ${signal} after ${secondsOf(ms)}.` : `Ended with ${code} after ${secondsOf(ms)}.`;
  let { head, tail } = look;
  const room = roomFor(agent);
  const isTooLong = Buffer.byteLength(head) + Buffer.byteLength(tail) > room;
  if (isTooLong) {
    // The end says more than the beginning, as in the limits of the machine itself.
    [head, tail] = [cut(head, Math.floor(room / 4), 'start'), cut(isWhole ? head : tail, Math.floor((room * 3) / 4), 'end')];
  }
  const rest = file ? `The whole output is in ${file}` : 'The middle was left out. Write the output into a file to read all of it';
  const out = isWhole && !isTooLong ? head : `${head}\n[${bytes} bytes in all. ${rest}]\n${tail}`;
  return `${how}\n${out.trim() === '' ? '(no output)' : out}`;
}

const { commandChars } = MACHINE_LIMITS;
const TOO_LONG_COMMAND = `More than ${commandChars} characters. Write it into a file with workspace_write and run that.`;

const workspaceRun = tool({
  name: 'workspace_run',
  title: 'Run a command',
  description:
    `Runs a command with bash on your computer, as root, in your folder. Waits for its end, but at most as long as "wait" says ` +
    `(${MACHINE_LIMITS.waitMs / 1_000} seconds, at most ${MACHINE_LIMITS.longestWaitMs / 1_000}). What takes longer goes on as a job, ` +
    `and workspace_job looks after it. At most ${MACHINE_LIMITS.jobsAtOnce} at the same time.`,
  schema: {
    type: 'object',
    properties: { command: { type: 'string' }, why: WHY, wait: { type: 'number', description: 'Seconds' } },
    required: ['command', 'why'],
    additionalProperties: false,
  },
  looks: false,
  args: z.object({ command: z.string().min(1).max(commandChars, TOO_LONG_COMMAND), why: Why, wait: Seconds }),
  shown: ({ why, command }) => ({ why, command }),
  async run({ command, wait }, { id, agent, line, signal }) {
    const look = await line.run(id, command, { waitMs: wait * 1_000, signal });
    return { text: describeJob(id, look, agent), job: { id, look } };
  },
});

const workspaceJob = tool({
  name: 'workspace_job',
  title: 'Look after a job',
  description:
    'For a command that is still running on your computer. "look" says at once how it stands, ' +
    `"wait" waits for its end, at most ${MACHINE_LIMITS.longestWaitMs / 1_000} seconds, and "stop" ends it with everything it started.`,
  schema: {
    type: 'object',
    properties: { job: { type: 'string', description: 'Its name, as workspace_run gave it' }, do: { type: 'string', enum: ['look', 'wait', 'stop'] }, why: WHY },
    required: ['job', 'do', 'why'],
    additionalProperties: false,
  },
  looks: false,
  args: z.object({ job: z.string().min(1).max(40), do: z.enum(['look', 'wait', 'stop']), why: Why }),
  shown: ({ why, job, do: what }) => ({ why, command: `${what} ${job}` }),
  async run({ job, do: what }, { agent, line, jobs, signal }) {
    if (!jobs.has(job)) throw new Refused('no_such_job');
    if (what !== 'stop') {
      const look = await line.look(job, { waitMs: what === 'wait' ? MACHINE_LIMITS.longestWaitMs : 0, signal });
      return { text: describeJob(job, look, agent), job: { id: job, look } };
    }
    const { left, ...look } = await line.stop(job);
    const words = left > 0 ? `\n[${left} of the programs that it started did not end.]` : '';
    return { text: describeJob(job, look, agent) + words, job: { id: job, look } };
  },
});

const PATH = { type: 'string', description: 'From your folder on, or from / on' } as const;
const Path = z.string().min(1).max(4_096);

const workspaceRead = tool({
  name: 'workspace_read',
  title: 'Read a file',
  description: 'Reads a text file on your computer. A long one comes in parts of whole lines: "from" says with which line to begin.',
  schema: {
    type: 'object',
    properties: { path: PATH, from: { type: 'integer', minimum: 1, description: 'The first line is 1' }, why: WHY },
    required: ['path', 'why'],
    additionalProperties: false,
  },
  looks: true,
  args: z.object({ path: Path, from: z.number().int().min(1).default(1), why: Why }),
  shown: ({ why, path }) => ({ why, command: path }),
  async run({ path, from }, { agent, line }) {
    const { text, lines, next, isCut } = await line.read(path, { from, mostBytes: roomFor(agent) });
    if (lines === 0) return { text: '[The file is empty.]' };
    if (text === '') return { text: `[The file has only ${lines} lines.]` };
    const head = `[Lines ${from} to ${next === null ? lines : next - 1} of ${lines}]\n`;
    const isCutHere = isCut ? '\n[This line is longer than one part, and its rest is not here. Use a command to see it.]' : '';
    return { text: `${head}${text}${isCutHere}${next === null ? '' : `\n[There is more. Go on from line ${next}.]`}` };
  },
});

const KB = 1024;
const tooLong = (): StepResult => ({
  text: `This is too much at once: ${MACHINE_LIMITS.writeBytes / KB} KB are the most. Write it in parts, or let a program make it.`, isError: true,
});

const workspaceWrite = tool({
  name: 'workspace_write',
  title: 'Write a file',
  description: `Writes a whole text file on your computer, at most ${MACHINE_LIMITS.writeBytes / KB} KB. What was in it before is gone. Folders on the way are made.`,
  schema: {
    type: 'object',
    properties: { path: PATH, text: { type: 'string', description: 'All of it' }, why: WHY },
    required: ['path', 'text', 'why'],
    additionalProperties: false,
  },
  looks: false,
  args: z.object({ path: Path, text: z.string(), why: Why }),
  shown: ({ why, path }) => ({ why, command: path }),
  async run({ path, text }, { line, project }) {
    const bytes = Buffer.byteLength(text);
    if (bytes > MACHINE_LIMITS.writeBytes) return tooLong();
    const note = staysThereNote(project, path);
    await line.write(path, text);
    return { text: `Written: ${bytes} bytes.${note}` };
  },
});

const workspaceChange = tool({
  name: 'workspace_change',
  title: 'Change a file',
  description: 'Replaces one place in a text file on your computer. The old text has to be in it exactly once, letter by letter, so take whole lines.',
  schema: {
    type: 'object',
    properties: { path: PATH, old: { type: 'string', description: 'What stands there now' }, new: { type: 'string', description: 'What comes in its place' }, why: WHY },
    required: ['path', 'old', 'new', 'why'],
    additionalProperties: false,
  },
  looks: false,
  args: z.object({ path: Path, old: z.string(), new: z.string(), why: Why }),
  shown: ({ why, path }) => ({ why, command: path }),
  async run({ path, old, new: fresh }, { line, project }) {
    if (Buffer.byteLength(old) + Buffer.byteLength(fresh) > MACHINE_LIMITS.writeBytes) return tooLong();
    const note = staysThereNote(project, path);
    return { text: `Changed in line ${await line.change(path, old, fresh)}.${note}` };
  },
});

export const MACHINE_TOOL_DEFS: readonly MachineToolDef[] = [workspaceRun, workspaceJob, workspaceRead, workspaceWrite, workspaceChange];
