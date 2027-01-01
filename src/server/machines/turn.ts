import { setTimeout as sleep } from 'node:timers/promises';
import { MACHINE_LIMITS, type MachineStep } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { CallWatch, GatewayTool, ToolAnswer, TurnParts } from '../connections/gateway.js';
import { MachineEnded } from './ended.js';
import type { Hold, Woken } from './holder.js';
import { LineEnded, patience, Refused, type JobLook } from './line.js';
import type { ToldProject } from './project/types.js';
import type { MachineStore } from './store.js';
import { MACHINE_TOOL_DEFS, type MachineToolDef, type StepResult } from './tools.js';

export interface TurnDeps {
  store: MachineStore;
  now(): number;
  /** A step began or ended. */
  stepChanged(threadId: string, step: MachineStep): void;
  /** Ends the machine from outside, for whoever uses it. */
  stop(machineId: string, why: MachineEnded): void;
  /** For tests, which want to see the end of a long answer. */
  answerMs?: number;
  tools?: readonly MachineToolDef[];
  /** The project that is in the workspace during this answer. */
  project?: Pick<ToldProject, 'suggests' | 'staysThere'> | null;
}

export interface TurnOf {
  threadId: string;
  runId: string;
  messageId: string;
  agent: ProviderId;
}

/** What is left running gets so long to end when the answer is over. */
const END_MS = 5_000;
const no = (text: string): ToolAnswer => ({ text, isError: true });

/** What one answer does in a machine that is awake. Speaks with the gateway like the calls of connections do. */
export class MachineTurn implements TurnParts {
  readonly tools: readonly GatewayTool[];
  private readonly defs: ReadonlyMap<string, MachineToolDef>;
  /** Commands of this answer that have not ended, as far as anybody has seen. */
  private readonly running = new Set<string>();
  private readonly started = new Set<string>();
  private steps = 0;
  private takeBack: (() => void) | undefined;
  private isOver = false;

  constructor(
    private readonly deps: TurnDeps,
    private readonly of: TurnOf,
    private readonly hold: Hold,
    private readonly woken: Woken,
  ) {
    const defs = deps.tools ?? MACHINE_TOOL_DEFS;
    this.defs = new Map(defs.map((def) => [def.name, def]));
    this.tools = defs.map(({ name, title, description, schema, looks }) => ({ given: name, title, description, schema, looks }));
  }

  /** These tools have a paragraph of their own in the prompt. */
  facts = (): ReturnType<TurnParts['facts']> => ({ services: [], mayAct: true, unattended: false, done: [] });

  /**
   * The whole call counts as waiting for the owner: the time in which a program thinks has a limit of its own, and what goes
   * on in the workspace has the one that is kept here.
   */
  async call(given: string, args: unknown, watch: CallWatch): Promise<ToolAnswer> {
    const goOn = watch.ownerWaits();
    try {
      return await this.step(given, args, watch);
    } finally {
      goOn();
    }
  }

  private async step(given: string, args: unknown, watch: CallWatch): Promise<ToolAnswer> {
    const def = this.defs.get(given);
    if (!def) return no('There is no such tool.');
    if (this.isOver || this.hold.signal.aborted) return no('The workspace is switched off. Go on without it.');
    const { steps, answerMs } = MACHINE_LIMITS;
    this.steps += 1;
    if (this.steps > steps) return no(`This answer has used all of its ${steps} steps. Say what is done and what is left.`);
    this.takeBack ??= patience(this.deps.answerMs ?? answerMs, () => this.deps.stop(this.hold.machineId, new MachineEnded('time')));
    const read = def.args.safeParse(args);
    if (!read.success) return no(`Nothing was done. ${read.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('. ')}`);
    watch.wentOut();
    return this.run(def, read.data, watch.signal);
  }

  private async run(def: MachineToolDef, args: never, signal: AbortSignal): Promise<ToolAnswer> {
    const { store, now, stepChanged } = this.deps;
    const { threadId } = this.of;
    const { why, command } = def.shown(args);
    const { id, ...begun } = store.startStep({ ...this.of, machineId: this.hold.machineId, tool: def.name, why, command }, now());
    stepChanged(threadId, { id, ...begun });
    this.hold.doing(begun.why);
    // By its name the machine knows a command whose start is still on its way.
    if (def.name === 'workspace_run') {
      this.running.add(id);
      this.started.add(id);
    }
    try {
      const result = await def.run(args, {
        id, signal, agent: this.of.agent, line: this.woken.line, folders: this.woken.folders, jobs: this.started, project: this.deps.project,
      });
      this.note(id, result);
      return { text: result.text, isError: result.isError === true };
    } catch (error) {
      if (signal.aborted) {
        // Nobody asks for the result any more. A command would go on without this.
        if (this.running.has(id)) await this.stopJob(id);
        else this.end(id, 'stopped');
        return no('The call was stopped.');
      }
      this.running.delete(id);
      if (error instanceof LineEnded) {
        this.end(id, 'unknown');
        // Whoever says something impossible or nothing at all is not asked again.
        this.deps.stop(this.hold.machineId, new MachineEnded('away'));
        return no('The workspace does not answer any more.');
      }
      const words = error instanceof Refused ? error.message : 'This did not work.';
      this.end(id, 'failed', { tail: words });
      return no(words);
    }
  }

  /** What a result says about a job, and about the step itself. */
  private note(id: string, { text, isError, job }: StepResult): void {
    if (job && this.started.has(job.id)) this.saw(job.id, job.look);
    if (job?.id !== id) this.end(id, isError ? 'failed' : 'done', isError ? { tail: text } : {});
  }

  private saw(id: string, { state, code, head, tail }: JobLook): void {
    if (state === 'running') return;
    this.running.delete(id);
    this.end(id, state === 'stopped' ? 'stopped' : code === 0 ? 'done' : 'failed', { exitCode: code, tail: head + tail });
  }

  private end(id: string, state: Parameters<MachineStore['endStep']>[1]['state'], o: { exitCode?: number | null; tail?: string } = {}): void {
    const step = this.deps.store.endStep(id, { state, ...o }, this.deps.now());
    if (step) this.deps.stepChanged(this.of.threadId, step);
  }

  private async stopJob(id: string): Promise<void> {
    try {
      this.saw(id, await this.woken.line.stop(id));
    } catch {
      // It has not begun, or the line is gone and everything with it.
      this.running.delete(id);
      this.end(id, 'stopped');
    }
  }

  /** A command that has ended can have left something that goes on. It would work into the answer of somebody else. */
  private async stopRest(): Promise<void> {
    if (this.started.size > 0) await this.woken.line.stopAll().catch(() => undefined);
  }

  /** The answer is over. What it started ends, and what comes too late reaches nothing. `isStopped`: the machine goes off right after this. */
  async close(isStopped = false): Promise<void> {
    if (this.isOver) return;
    this.isOver = true;
    this.takeBack?.();
    if (this.woken.line.ended === null && !isStopped) {
      const limit = new AbortController();
      await Promise.race([
        Promise.all([...this.running].map((id) => this.stopJob(id))).then(() => this.stopRest()),
        sleep(END_MS, undefined, { ref: false, signal: limit.signal }).catch(() => undefined),
      ]);
      limit.abort();
    }
    for (const id of this.running) this.end(id, 'stopped');
    if (!isStopped) await this.hold.count();
  }
}
