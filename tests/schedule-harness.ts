import crypto from 'node:crypto';
import { afterEach, vi } from 'vitest';
import type { AccessOverview, RunCeiling } from '../src/shared/access.js';
import type { LibraryCode } from '../src/shared/library-words.js';
import { nextTimes, wallClock, type ScheduledTask, type ScheduleView } from '../src/shared/schedules.js';
import type { ProviderHealth, ProviderId, TransportMode } from '../src/shared/types.js';
import type { WorkflowPlan, WorkflowState, WorkflowView } from '../src/shared/workflows.js';
import type { AdapterRegistryLike } from '../src/server/adapters/types.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { ThreadEventBus } from '../src/server/orchestrator/event-bus.js';
import type { ScheduleDeps } from '../src/server/schedules/index.js';
import { Scheduler } from '../src/server/schedules/scheduler.js';
import { ScheduleStore } from '../src/server/schedules/store.js';
import { viewOf } from '../src/server/schedules/view.js';
import { TICK_MS } from '../src/server/schedules/watch.js';
import type { World } from '../src/server/schedules/world.js';
import type { WorkflowRunner } from '../src/server/workflows/types.js';
import { noLinked } from './linked-harness.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** What a stand-in for the workflow runner answers, and how long that takes. */
export interface Reply {
  text?: string;
  state?: WorkflowState;
  why?: LibraryCode;
  asked?: number;
  takes?: number;
}

interface Workflow {
  id: string;
  threadId: string;
  plan: WorkflowPlan;
  state: WorkflowState;
  why: LibraryCode | null;
  runId: string;
  until: number;
  reply: Reply;
  agent: ProviderId;
}

type Listener = Parameters<WorkflowRunner['onEnd']>[0];

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
  vi.useRealTimers();
});

export const BRIEFING: ScheduledTask = {
  title: 'Morning briefing',
  ask: 'What should it look at?',
  question: 'The weather in Leeds and cycling news',
  text: 'Write the briefing for the day named below.',
  needs: ['web'],
  rule: { every: 'day', at: '06:50' },
  zone: 'Europe/London',
  usefulMinutes: 300,
  tell: 'always',
  remembers: 1,
  who: [],
  prefer: [],
  web: true,
  projectId: null,
};

export const LESSON: ScheduledTask = {
  ...BRIEFING,
  title: 'Learn a little',
  question: 'Spanish for a holiday in May',
  text: 'Give the user the next small lesson.',
  needs: [],
  web: false,
  remembers: 5,
};

const ALL: RunCeiling = Object.fromEntries(
  ['antigravity', 'claude', 'grok', 'codex'].map((agent) => [agent, { web: true, files: true, changes: false }]),
);
export const PHONE = { sessionId: null, label: 'Phone' };

/** A Mac with a clock that the test moves, a real database and agents that only exist here. */
export class FakeMac {
  readonly repo: Repository;
  readonly pushes: { threadId: string | null; body: string }[] = [];
  readonly plans: { at: number; plan: WorkflowPlan }[] = [];
  readonly transports: Partial<Record<ProviderId, TransportMode>> = {};
  readonly health: Partial<Record<ProviderId, Partial<ProviderHealth>>> = {};
  readonly limits: AccessOverview['agents'] = [];
  reply: (plan: WorkflowPlan) => Reply = () => ({ text: 'Rain until noon.' });
  isOffline = false;
  /** What happens after everything was looked at, and before the runner begins. */
  justBefore = () => {};
  /** Whether a host is found, asked after an answer that failed. */
  finds = true;
  build = 'one';
  timers = 0;
  scheduler!: Scheduler;
  /** What the runner has stored. It outlives a restart. */
  readonly workflows: Workflow[] = [];
  private bootedAt = 0;
  private tick: (() => void) | null = null;
  private listener: Listener = () => {};

  constructor(
    start = '2027-01-04T05:00:00Z',
    readonly db = new DbClient(':memory:'),
  ) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(start));
    this.repo = new Repository(db);
    this.bootedAt = Date.now() - DAY;
    closers.push(() => {
      this.scheduler.stop();
      this.db.close();
    });
    this.launch();
  }

  get now(): number {
    return Date.now();
  }

  /** What the clocks in the zone of a task show, as "2027-01-04 06:50". */
  wall(at = this.now, zone = 'Europe/London'): string {
    return new Date(wallClock(at, zone)).toISOString().slice(0, 16).replace('T', ' ');
  }

  launch(): void {
    this.tick = null;
    this.scheduler = new Scheduler(this.deps(), this.world());
    this.scheduler.start();
  }

  /** Time goes by, and the Mac is awake. While nothing goes on, fewer looks are enough for a test. */
  async pass(ms: number): Promise<void> {
    const end = Math.round(this.now + ms);
    while (this.now < end) {
      vi.setSystemTime(Math.min(end, this.now + (this.isQuiet() ? 3 : 1) * TICK_MS));
      await this.look();
    }
  }

  async until(wall: string, zone = 'Europe/London'): Promise<void> {
    await this.pass(this.timeUntil(wall, zone));
  }

  /** The lid is closed. An answer that was being written does not get further. */
  async sleep(ms: number): Promise<void> {
    vi.setSystemTime(Math.round(this.now + ms));
    for (const workflow of this.workflows.filter(({ state }) => state === 'working')) {
      workflow.until = this.now;
      workflow.reply = { state: 'gaps', why: 'agent_failed', asked: 1 };
    }
    await this.look();
  }

  async sleepUntil(wall: string, zone = 'Europe/London'): Promise<void> {
    await this.sleep(this.timeUntil(wall, zone));
  }

  /** Sleeps until shortly before the next time of a task, and stays awake while it runs. */
  async runNext(id: string): Promise<void> {
    await this.sleep(Math.max(0, this.view(id).nextDueAt! - this.now - 5 * MINUTE));
    await this.pass(8 * MINUTE);
  }

  private timeUntil(wall: string, zone: string): number {
    const [date, at] = wall.split(' ') as [string, string];
    return (nextTimes({ every: 'once', date, at }, zone, this.now, 1)[0] ?? this.now) - this.now;
  }

  private isQuiet(): boolean {
    return !this.db.get(`SELECT 1 FROM scheduled_runs WHERE state IN ('waiting', 'running')`);
  }

  setClock(iso: string): void {
    vi.setSystemTime(Date.parse(iso));
  }

  /** The app ends in the middle of whatever it does, and starts again after `ms`. */
  async restart(ms: number, how: { isOff?: boolean; build?: string; cutOff?: Reply } = {}): Promise<void> {
    this.scheduler.stop();
    vi.setSystemTime(Math.round(this.now + ms));
    if (how.isOff) this.bootedAt = this.now - MINUTE;
    if (how.build) this.build = how.build;
    for (const workflow of this.workflows.filter(({ state }) => state === 'working')) {
      if (how.cutOff) workflow.reply = how.cutOff;
      workflow.until = this.now + (workflow.reply.takes ?? MINUTE);
    }
    this.launch();
    await this.scheduler.settled();
  }

  async look(): Promise<void> {
    for (const workflow of this.workflows) if (workflow.state === 'working' && this.now >= workflow.until) this.end(workflow);
    if (!this.isQuiet()) await this.settled();
    this.tick?.();
    if (!this.isQuiet()) await this.settled();
  }

  add(task: Partial<ScheduledTask> = {}, id: string = crypto.randomUUID(), on = true): string {
    this.scheduler.save(id, { task: { ...BRIEFING, ...task }, on, ceiling: ALL }, PHONE);
    return id;
  }

  /** Read from the database, because a device that asks counts as one that is there. */
  view(id: string): ScheduleView {
    const store = new ScheduleStore(this.db);
    return viewOf(store, store.task(id)!);
  }

  /** The history in words, oldest first: "2027-01-04 06:50 ready". */
  history(id: string): string[] {
    const { task, history } = this.view(id);
    return history.toReversed().map(({ dueAt, lastDueAt, state, why, times }) => {
      const when = this.wall(dueAt, task.zone) + (times > 1 ? ` to ${this.wall(lastDueAt, task.zone)} (${times})` : '');
      return [when, state, why].filter(Boolean).join(' ');
    });
  }

  get told(): string[] {
    return this.pushes.map(({ body }) => body);
  }

  stop(id: string): void {
    const workflow = this.workflows.find((one) => one.id === id)!;
    workflow.reply = { state: 'stopped', asked: 1 };
    this.end(workflow);
  }

  private async settled(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    await this.scheduler.settled();
  }

  private end(workflow: Workflow): void {
    const isGone = !this.repo.getThread(workflow.threadId);
    const reply: Reply = isGone ? { state: 'stopped' } : workflow.reply;
    const { state = 'done', why = null, text, asked = 1 } = reply;
    workflow.state = state;
    workflow.why = why;
    if (state === 'done') {
      const { threadId, runId, agent } = workflow;
      this.repo.createMessage({ threadId, runId, role: 'assistant', kind: 'reply', agentId: agent, content: text ?? 'Rain.', status: 'completed' });
    }
    if (!isGone) this.finishRun(workflow, state);
    this.listener(workflow.id, state, why, asked);
  }

  private finishRun(workflow: Workflow, state: Workflow['state']): void {
    this.repo.updateRunStatus(workflow.runId, state === 'done' ? 'completed' : 'failed');
    this.repo.appendEvent({ threadId: workflow.threadId, runId: workflow.runId, type: 'run.completed', payload: {} });
  }

  private runner(): WorkflowRunner {
    const show = (workflow: Workflow): WorkflowView => ({
      id: workflow.id,
      title: workflow.plan.title,
      state: workflow.state,
      part: 1,
      problem: workflow.why && { code: workflow.why },
      steps: [{ title: 'Write', state: 'now', part: 1, seats: [{ agent: workflow.agent, runId: workflow.runId }] }],
      runIds: [workflow.runId],
      resultRunId: workflow.state === 'done' ? workflow.runId : null,
      nextAgent: null,
    });
    return {
      begin: (id, threadId, plan) => {
        this.justBefore();
        this.plans.push({ at: this.now, plan });
        const agent = plan.task!.who[0]!;
        const { run } = this.repo.createRun({
          threadId,
          mode: 'parallel',
          quality: 'fast',
          selectedAgents: [agent],
          status: 'running',
          configSnapshot: { extras: { partOf: { workflow: id, part: 1, of: 1, title: plan.title, task: { id: plan.task!.id, dueAt: plan.task!.dueAt } } } },
        });
        this.repo.createMessage({ threadId, runId: run.id, role: 'user', kind: 'prompt', content: plan.question, status: 'completed' });
        const reply = this.reply(plan);
        const workflow: Workflow = { id, threadId, plan, state: 'working', why: null, runId: run.id, until: this.now + (reply.takes ?? MINUTE), reply, agent };
        this.workflows.push(workflow);
        return show(workflow);
      },
      act: (id) => {
        const workflow = this.workflows.find((one) => one.id === id)!;
        this.stop(id);
        return show(workflow);
      },
      view: (threadId) => this.workflows.filter((one) => one.threadId === threadId).map(show),
      isBusy: (threadId) => this.workflows.some((one) => one.threadId === threadId && one.state === 'working'),
      onEnd: (listener) => {
        this.listener = listener;
      },
      start: () => {},
      checkSoon: () => {},
      stop: () => {},
    };
  }

  private world(): World {
    return {
      isOffline: () => this.isOffline,
      canFind: async () => this.finds,
      bootedAt: () => this.bootedAt,
      build: this.build,
    };
  }

  private deps(): ScheduleDeps {
    const healthOf = async (provider: ProviderId) =>
      ({ provider, enabled: true, ready: true, authStatus: 'ok', circuitState: 'closed', resetsAtMs: null, ...this.health[provider] }) as ProviderHealth;
    const adapters = {
      ...noLinked((provider) => this.transports[provider] ?? 'cli-oneshot'),
      getCapabilities: () => ({ access: { web: true, files: true, changes: true } }),
      getConfiguredTransport: (provider: ProviderId) => this.transports[provider] ?? 'cli-oneshot',
      getHealth: healthOf,
      getAllHealth: () => Promise.all((['antigravity', 'claude', 'grok', 'codex'] as const).map(healthOf)),
    } as unknown as AdapterRegistryLike;
    return {
      config: { dataDir: '/tmp/none/data', sandboxDir: '/tmp/none/sandbox', secretGuardMode: 'block' },
      repo: this.repo,
      adapters,
      eventBus: new ThreadEventBus(this.repo),
      push: {
        tell: async (threadId: string | null, body: string) => {
          this.pushes.push({ threadId, body });
          return { sent: 1, removed: 0 };
        },
      },
      clock: {
        now: () => this.now,
        every: (_ms: number, fn: () => void) => {
          this.timers++;
          this.tick = fn;
          return () => {
            this.timers--;
            this.tick = null;
          };
        },
      },
      logger: { warn: (event: string, facts: object) => this.warnings.push(`${event} ${JSON.stringify(facts)}`), info: () => {}, error: () => {}, debug: () => {} },
      runner: this.runner(),
    } as unknown as ScheduleDeps;
  }
  readonly warnings: string[] = [];
}
