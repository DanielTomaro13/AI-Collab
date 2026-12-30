import crypto from 'node:crypto';
import { AppError } from '../../shared/errors.js';
import type { LibraryCode } from '../../shared/library-words.js';
import {
  isNothingNew,
  nextTimes,
  SCHEDULE_LIMITS,
  type ProblemFacts,
  type SchedulesOverview,
  type ScheduleView,
} from '../../shared/schedules.js';
import type { ProviderId, ThreadRecord } from '../../shared/types.js';
import type { WorkflowState } from '../../shared/workflows.js';
import { readChosenTexts, writeChosenTexts } from '../db/chosen-texts.js';
import { RunConflictError } from '../db/repo.js';
import { newestText } from '../orchestrator/earlier-results.js';
import { planOf, sayDay } from './briefing.js';
import { StartGate, type Hold, type Starters } from './gate.js';
import type { ScheduleDeps } from './index.js';
import { ScheduleNotices } from './notices.js';
import { OwnerActs } from './owner-acts.js';
import { newLine, ScheduleStore, type Line, type StoredTask } from './store.js';
import type { AskingDevice, DoNow, SaveSchedule, Schedules, WishChange } from './types.js';
import { overviewOf, viewOf } from './view.js';
import { ClockWatch, TICK_MS, type Away } from './watch.js';
import type { World } from './world.js';

const MINUTE = 60_000;
/** A late one never comes closer than this to the next time. */
const APART_MS = 30 * MINUTE;
/** After the clock was set back, a line that is done stays only when it lies no further ahead. */
const DONE_AHEAD_MS = 120 * MINUTE;
const MAX_STARTS = 2;
/** Falling asleep in the middle is nobody's fault, and whoever is at a limit may only find out when asked. */
const MORE_STARTS: Partial<Record<LibraryCode, number>> = { asleep: 3, limit: 4, signed_out: 4 };

/** An answer that ended for one of these can still come when that is over. */
const COMES_LATER: readonly string[] = [
  'asleep',
  'busy',
  'offline',
  'limit',
  'signed_out',
  'left_for_you',
  'daily_limit',
  'nobody_ready',
] satisfies LibraryCode[];

/** Does what is due. Everything it knows is stored, so it can be stopped at any moment. */
export class Scheduler implements Schedules {
  private readonly store: ScheduleStore;
  private readonly watch: ClockWatch;
  private readonly gate: StartGate;
  private readonly notices: ScheduleNotices;
  private readonly owner: OwnerActs;
  private stopTimer: (() => void) | null = null;
  private isRunning = false;
  /** There was nothing to wait for, so the time until now is no gap. */
  private wasIdle = false;
  private starting: Promise<void> | null = null;
  /** Something was added while it was already clear what the look that goes on would see. */
  private wantsAnotherLook = false;
  /** Workflows during which the Mac was asleep. */
  private readonly slept = new Set<string>();
  /** Workflows whose end is just being looked at. */
  private readonly ending = new Set<string>();

  constructor(
    private readonly deps: ScheduleDeps,
    world: World,
  ) {
    this.store = new ScheduleStore(deps.repo.db);
    this.watch = new ClockWatch(this.store, world);
    this.gate = new StartGate(deps, this.store, world);
    this.notices = new ScheduleNotices(deps.push, this.store, deps.logger);
    this.owner = new OwnerActs(deps, this.store, this.gate);
    deps.runner.onEnd((id, state, why, asked) => this.ended(id, state, why, asked));
  }

  start(): void {
    this.isRunning = true;
    this.keepTime();
    if (this.stopTimer) this.check();
  }

  stop(): void {
    this.isRunning = false;
    this.stopTimer?.();
    this.stopTimer = null;
  }

  /** Until it is clear whether something could start. */
  async settled(): Promise<void> {
    while (this.starting) await this.starting;
  }

  check(): void {
    if (this.deps.repo.db.isClosed) return;
    const now = this.deps.clock.now();
    this.deps.repo.db.transaction(() => {
      const { away, wasSetBack } = this.watch.look(now);
      if (wasSetBack) this.setBack(now);
      this.lookAfterRunning(away);
      for (const stored of this.tasksOn()) {
        const gone = this.whatIsGone(stored);
        if (gone) this.pause(stored, gone);
        else this.due(stored, now, away);
      }
      this.giveUpLate(now);
      if (away) this.notices.isBack(away);
    });
    this.notices.flushPaused();
    this.notices.flushMissed();
    this.stopForSignedOut();
    this.startNext();
    this.keepTime();
  }

  // What the owner asks for

  ofThread(threadId: string): ScheduleView | null {
    this.watch.deviceAsked(this.deps.clock.now());
    const stored = this.store.taskOfThread(threadId);
    return stored ? viewOf(this.store, stored, this.gate) : null;
  }

  overview(): SchedulesOverview {
    this.watch.deviceAsked(this.deps.clock.now());
    return overviewOf(this.store, this.gate);
  }

  save(id: string, change: SaveSchedule, device: AskingDevice): ScheduleView {
    return this.act(id, () => this.owner.save(id, change, device));
  }

  async doNow(id: string, how: DoNow, device: AskingDevice): Promise<ScheduleView> {
    this.act(id, () => this.owner.doNow(id, how, device));
    this.startNext();
    await this.settled();
    return viewOf(this.store, this.owner.get(id), this.gate);
  }

  wish(id: string, change: WishChange, device: AskingDevice): ScheduleView {
    return this.act(id, () => this.owner.wish(id, change, device));
  }

  seen(id: string): void {
    this.store.markSeen(id, this.deps.clock.now());
  }

  pauseAll(): void {
    this.actOnAll(() => this.owner.pauseAll());
  }

  goOnWithAll(): void {
    this.actOnAll(() => this.owner.goOnWithAll());
  }

  remove(id: string): void {
    const running = this.store.lines(id).find(({ state }) => state === 'running');
    const threadId = this.store.task(id)?.threadId ?? null;
    this.deps.repo.db.transaction(() => this.owner.remove(id));
    if (running?.workflowRunId) this.stopWorkflow(running.workflowRunId);
    this.tellDevices(threadId);
    this.keepTime();
  }

  countOf(sessionId: string): number {
    return this.store.tasks().filter(({ state, onSessionId }) => state === 'on' && onSessionId === sessionId).length;
  }

  signedInAgain(before: string, device: AskingDevice): void {
    this.tryTo(() => {
      if (this.stopTimer) this.check();
      for (const { id, state, why, onSessionId, task } of this.store.tasks()) {
        const isPausedForIt = state === 'paused' && why === ('device_signed_out' satisfies LibraryCode);
        // One that uses connections waits for a new yes of the owner.
        if (onSessionId !== before || task.connections || (state !== 'on' && !isPausedForIt)) continue;
        // One that cannot go on stays paused, and says why once the owner switches it on.
        this.tryTo(() => this.act(id, () => this.owner.goOnFor(id, device)));
      }
    });
  }

  /** Whatever goes wrong here does not end what is around it. */
  private tryTo(act: () => void): void {
    try {
      act();
    } catch (err) {
      this.log(err);
    }
  }

  private act(id: string, change: () => StoredTask): ScheduleView {
    // What is due already belongs to the task as it was.
    if (this.stopTimer) this.check();
    const stored = this.deps.repo.db.transaction(change);
    this.tellDevices(stored.threadId);
    this.keepTime();
    return viewOf(this.store, this.owner.get(id), this.gate);
  }

  private actOnAll(change: () => void): void {
    if (this.stopTimer) this.check();
    this.deps.repo.db.transaction(change);
    for (const { threadId } of this.store.tasks()) this.tellDevices(threadId);
    this.keepTime();
  }

  private stopWorkflow(id: string): void {
    try {
      this.deps.runner.act(id, { do: 'stop' });
    } catch (err) {
      this.log(err);
    }
  }

  // Time

  /** The timer goes only while there is something to wait for. */
  private keepTime(): void {
    const isNeeded = this.isRunning && this.store.hasWork();
    if (isNeeded && !this.stopTimer) {
      // The first look after a start compares with the one before the app was stopped.
      if (this.wasIdle) this.watch.begin(this.deps.clock.now());
      this.stopTimer = this.deps.clock.every(TICK_MS, () => {
        try {
          this.check();
        } catch (err) {
          this.log(err);
        }
      });
    }
    if (!isNeeded && this.stopTimer) {
      this.stopTimer();
      this.stopTimer = null;
    }
    this.wasIdle = !isNeeded;
  }

  private tasksOn(): StoredTask[] {
    if (this.store.state().all_paused) return [];
    return this.store.tasks().filter(({ state }) => state === 'on');
  }

  /** The clock was ahead, so what was only written down as missed is still to come. */
  private setBack(now: number): void {
    this.store.forgetFuture(now, now + DONE_AHEAD_MS);
    for (const stored of this.tasksOn()) {
      this.store.putTask({ ...stored, nextDueAt: nextTimes(stored.task.rule, stored.task.zone, now, 1)[0] ?? null });
    }
  }

  /** Writes down each time that has come. Only the newest may still run, and only while it is of use. */
  private due(stored: StoredTask, now: number, away: Away | null): void {
    const { id, task, nextDueAt } = stored;
    if (nextDueAt === null) return this.switchOffWhenDone(stored);
    if (nextDueAt > now) return;
    const times: number[] = [];
    let next: number | undefined = nextDueAt;
    while (next !== undefined && next <= now) {
      times.push(next);
      [next] = nextTimes(task.rule, task.zone, next, 1);
    }
    const last = times.at(-1)!;
    const lateUntil = Math.min(last + task.usefulMinutes * MINUTE, (next ?? Infinity) - APART_MS);
    const comes = now < lateUntil;
    const missed = comes ? times.slice(0, -1) : times;
    const why = away ?? 'not_running';
    if (missed.length > 0) {
      const line = newLine(id, missed[0]!, {
        state: 'missed',
        why,
        times: missed.length,
        lastDueAt: missed.at(-1)!,
        finishedAt: now,
      });
      if (this.store.addLine(line) && !comes) this.notices.didNotRun(stored, line);
    }
    if (comes) this.store.addLine(newLine(id, last, { state: 'waiting', why: away, lateUntil }));
    this.store.putTask({ ...stored, nextDueAt: next ?? null });
    if (next === undefined) this.switchOffWhenDone(this.store.task(id)!);
    this.tellDevices(stored.threadId);
  }

  /** Meant for once, and that has come. While it still waits the owner can switch it off. */
  private switchOffWhenDone(stored: StoredTask): void {
    if (this.store.lines(stored.id).some(({ state }) => state === 'waiting' || state === 'running')) return;
    this.store.putTask({ ...stored, state: 'off' });
    this.tellDevices(stored.threadId);
  }

  private giveUpLate(now: number): void {
    for (const line of this.store.waiting()) {
      if (line.lateUntil !== null && now >= line.lateUntil) this.miss(line, line.why ?? 'busy', line.about);
    }
  }

  // Starting

  private startNext(): void {
    if (!this.isRunning) return;
    if (this.starting) {
      this.wantsAnotherLook = true;
      return;
    }
    this.starting = this.tryToStart()
      .catch(this.log)
      .finally(() => {
        this.starting = null;
        const goesOn = this.wantsAnotherLook;
        this.wantsAnotherLook = false;
        if (goesOn) this.startNext();
      });
  }

  /** At most one at a time, so that ten tasks at one minute do not take every agent at once. */
  private async tryToStart(): Promise<void> {
    if (this.store.running().length > 0) return;
    const isSettled = this.watch.isSettled(this.deps.clock.now());
    for (const { taskId, dueAt } of this.store.waiting()) {
      const asked = this.store.line(taskId, dueAt);
      const stored = this.store.task(taskId);
      if (asked?.state !== 'waiting' || !stored || (!isSettled && !asked.byHand)) continue;
      const answer = await this.askGate(stored, asked);
      if (!this.isRunning || this.deps.repo.db.isClosed) return;
      // The owner may have changed something meanwhile.
      const line = this.store.line(taskId, dueAt);
      if (line?.state !== 'waiting') continue;
      if ('starters' in answer) {
        if (this.begin(this.store.task(taskId)!, line, answer.starters)) return;
      } else if (answer.pauses) this.cannotGoOn(line, answer.hold);
      else this.hold(line, answer.hold);
    }
    if (isSettled) this.notices.allCaughtUp();
  }

  private async askGate(stored: StoredTask, line: Line) {
    if (this.isForSignedOut(stored, line)) return { hold: { why: 'device_signed_out' as const }, pauses: true };
    return this.gate.look(stored, line);
  }

  private hold(line: Line, { why, about }: Hold): void {
    if (line.why === why && JSON.stringify(line.about) === JSON.stringify(about ?? null)) return;
    this.store.putLine({ ...line, why, about: about ?? null });
    this.tellDevices(this.store.task(line.taskId)?.threadId ?? null);
  }

  /** Waiting does not help. A try of a task that is not on only did not work. */
  private cannotGoOn(line: Line, hold: Hold): void {
    this.deps.repo.db.transaction(() => {
      const stored = this.store.task(line.taskId)!;
      // Another device than the one that switched it on may have asked for this time.
      const isOnlyThisTime = hold.why === 'device_signed_out' && !this.gate.isSignedOut(stored.onSessionId);
      if (stored.state === 'on' && !isOnlyThisTime) this.pause(stored, hold);
      const waits = this.store.line(line.taskId, line.dueAt);
      if (waits?.state === 'waiting') this.endLine(waits, { state: 'missed', why: hold.why, about: hold.about ?? null });
    });
    this.notices.flushPaused();
    this.keepTime();
  }

  private begin(stored: StoredTask, waiting: Line, starters: Starters): boolean {
    const { repo, runner, clock } = this.deps;
    const now = clock.now();
    const lines = this.store.lines(stored.id);
    const plan = planOf({ stored, line: waiting, lines, starters, repo, now });
    const threadId = this.conversationFor(stored, now);
    const workflowRunId = crypto.randomUUID();
    const line = this.store.putLine({
      ...waiting,
      state: 'running',
      starts: waiting.starts + 1,
      startedAt: now,
      workflowRunId,
      threadId,
      wasRead: repo.listThreadSummaries().find(({ id }) => id === threadId)?.unreadCount === 0,
    });
    try {
      runner.begin(workflowRunId, threadId, plan);
      this.tellDevices(threadId);
      return true;
    } catch (err) {
      this.log(err);
      const problem = err instanceof AppError ? err.problem : undefined;
      // The owner was faster and has asked something there meanwhile.
      const isBusy = err instanceof RunConflictError || problem === 'still_working';
      if (isBusy || problem === 'nobody_ready') this.store.putLine({ ...waiting, why: isBusy ? 'busy' : 'nobody_ready', about: null });
      else this.fail(line, 'agent_failed');
      return false;
    }
  }

  /** The conversation of a task. After many results it is a new one, because a long one opens slowly. */
  private conversationFor({ id, task, threadId }: StoredTask, now: number): string {
    const { repo } = this.deps;
    const old = repo.getThread(threadId!)!;
    if (this.store.timesIn(old.id, id) < SCHEDULE_LIMITS.resultsPerConversation) return old.id;
    return repo.db.transaction(() => {
      const next = this.owner.createConversation(old, task, old);
      const chosen = readChosenTexts(repo.db, old.id);
      if (chosen) writeChosenTexts(repo.db, next.id, chosen);
      this.store.putTask({ ...this.store.task(id)!, threadId: next.id });
      const until = sayDay(now, task.zone).split(' ').slice(1, 3).join(' ');
      repo.updateThread(old.id, { title: `${old.title} until ${until}`, archived: true });
      this.tellRenamed(old.id);
      return next.id;
    });
  }

  // Endings

  private ended(id: string, state: WorkflowState, why: LibraryCode | null, asked: number): void {
    const line = this.store.running().find((one) => one.workflowRunId === id);
    if (!line || this.ending.has(id)) return;
    // On waking, an answer that broke off is noticed before the clock is.
    const wasAsleep = this.slept.delete(id) || (this.stopTimer !== null && this.watch.isGap(this.deps.clock.now()));
    const counted = this.store.putLine({ ...line, questions: line.questions + asked });
    this.ending.add(id);
    // Where this fails the next look comes with the timer. At once it would fail again, and again.
    void this.settleEnd(counted, state, wasAsleep ? 'asleep' : why)
      .finally(() => this.ending.delete(id))
      .then(() => {
        if (this.isRunning) this.check();
      })
      .catch(this.log);
  }

  private async settleEnd(line: Line, state: WorkflowState, why: LibraryCode | null): Promise<void> {
    if (state === 'done') this.result(line);
    else if (state === 'stopped') this.endLine(line, { state: 'failed', why: this.whyStopped(line), about: null });
    else if (why && COMES_LATER.includes(why)) this.again(line, why);
    else if (why === 'cut_off' && this.watch.wasUpdated) this.again(line, 'updating');
    else if (why === 'cut_off' && this.tookTooLong(line)) this.again(line, why);
    else await this.failOrOffline(line, why ?? 'agent_failed');
  }

  /** The app was gone for so long that the workflow could not go on. Then it was not cut off twice. */
  private tookTooLong({ startedAt }: Line): boolean {
    return this.deps.clock.now() > (startedAt ?? 0) + SCHEDULE_LIMITS.runMinutes * MINUTE;
  }

  private result(line: Line): void {
    const { repo, runner, clock } = this.deps;
    const runId = runner.view(line.threadId!).find(({ id }) => id === line.workflowRunId)?.resultRunId;
    const text = runId ? newestText(repo, { runId, title: '' })?.content : undefined;
    if (!runId || !text) return this.fail(line, 'agent_failed');
    const stored = this.store.task(line.taskId)!;
    const isNothing = stored.task.tell === 'news' && isNothingNew(text);
    if (isNothing && line.wasRead) repo.markRead(line.threadId!);
    const done = this.store.putLine({
      ...line,
      state: isNothing ? 'nothing_new' : 'ready',
      runId,
      endSeq: repo.getLatestSeq(line.threadId!),
      finishedAt: clock.now(),
    });
    const task = this.store.putTask({ ...stored, failures: 0 });
    if (!isNothing) this.notices.ready(task, done);
    if (task.state === 'on' && this.isLeftUnread(task)) this.pause(task, { why: 'not_read' });
    this.tellDevices(line.threadId);
  }

  /** The newest results, since the task was switched on, lie there unopened. */
  private isLeftUnread({ id, onAt }: StoredTask): boolean {
    const results = this.store.lines(id).filter(({ state, finishedAt }) => state === 'ready' && finishedAt! >= (onAt ?? 0));
    const newest = results.slice(0, SCHEDULE_LIMITS.unopened);
    return newest.length === SCHEDULE_LIMITS.unopened && newest.every((line) => !this.store.wasOpened(line));
  }

  /** The runs that go on. One that the runner does not know any more was cut off before it began. */
  private lookAfterRunning(away: Away | null): void {
    for (const line of this.store.running()) {
      const isGone = !line.threadId || !this.deps.repo.getThread(line.threadId);
      const workflow = isGone ? undefined : this.deps.runner.view(line.threadId!).find(({ id }) => id === line.workflowRunId);
      if (workflow?.state === 'working') {
        if (away === 'asleep') this.slept.add(workflow.id);
      } else if (isGone) this.endLine(line, { state: 'failed', why: 'stopped', about: null });
      else if (!workflow) this.again(line, 'cut_off');
      else {
        const asked = workflow.steps.flatMap(({ seats }) => seats).filter(({ runId }) => runId).length;
        queueMicrotask(() => this.tryTo(() => this.ended(workflow.id, workflow.state, workflow.problem?.code ?? null, asked)));
      }
    }
  }

  /** It may start once more while it is of use. */
  private again(line: Line, why: LibraryCode): void {
    if (line.starts < (MORE_STARTS[why] ?? MAX_STARTS) && line.lateUntil !== null && this.deps.clock.now() < line.lateUntil) {
      this.store.putLine({ ...line, state: 'waiting', why, about: null });
      this.tellDevices(line.threadId);
    } else if (why === 'cut_off') this.fail(line, why);
    else this.miss(line, why);
  }

  private async failOrOffline(line: Line, why: LibraryCode): Promise<void> {
    const agent = this.agentOf(line);
    if (why === 'agent_failed' && agent && (await this.gate.lostConnection(agent))) this.again(line, 'offline');
    else this.fail(line, why, agent ? { agent } : null);
  }

  /** Whom the end of a workflow is about. */
  private agentOf({ threadId, workflowRunId }: Line): ProviderId | undefined {
    const workflow = threadId ? this.deps.runner.view(threadId).find(({ id }) => id === workflowRunId) : undefined;
    if (workflow?.problem?.agent) return workflow.problem.agent;
    return workflow?.steps.flatMap(({ seats }) => seats).findLast(({ runId }) => runId)?.agent;
  }

  private fail(line: Line, why: LibraryCode, about: ProblemFacts | null = null): void {
    const ended = this.endLine(line, { state: 'failed', why, about });
    const stored = this.store.task(line.taskId)!;
    const task = this.store.putTask({ ...stored, failures: stored.failures + 1 });
    if (task.state === 'on' && task.failures >= SCHEDULE_LIMITS.failures) {
      this.pause(task, { why: 'failed_3', about: { ...about, last: why } });
    } else this.notices.didNotRun(task, ended);
  }

  private miss(line: Line, why: string, about: ProblemFacts | null = null): void {
    const ended = this.endLine(line, { state: 'missed', why, about });
    this.notices.didNotRun(this.store.task(line.taskId)!, ended);
  }

  private endLine(line: Line, end: Pick<Line, 'state' | 'why' | 'about'>): Line {
    const ended = this.store.putLine({ ...line, ...end, finishedAt: this.deps.clock.now() });
    this.tellDevices(line.threadId ?? this.store.task(line.taskId)?.threadId ?? null);
    return ended;
  }

  // Pauses that nobody asked for

  private whatIsGone({ task, threadId, onSessionId }: StoredTask): Hold | null {
    const thread = threadId ? this.deps.repo.getThread(threadId) : undefined;
    if (!thread || thread.archived) return { why: 'conversation_gone' };
    if (this.gate.isSignedOut(onSessionId)) return { why: 'device_signed_out' };
    const agent = this.gate.whoIsGone(task);
    return agent ? { why: 'nobody_ready', about: { agent } } : null;
  }

  /** Whoever has asked for this time, or has switched the task on. The yes to connections ends with the latter in any case. */
  private isForSignedOut({ onSessionId, task }: StoredTask, { byHand, askedBy }: Line): boolean {
    const needsYes = task.connections !== undefined;
    return (byHand && this.gate.isSignedOut(askedBy)) || ((!byHand || needsYes) && this.gate.isSignedOut(onSessionId));
  }

  /** What has begun for a device does not go on without it either. */
  private stopForSignedOut(): void {
    for (const line of this.store.running()) {
      const stored = this.store.task(line.taskId)!;
      if (line.workflowRunId && this.isForSignedOut(stored, line)) this.stopWorkflow(line.workflowRunId);
    }
  }

  private whyStopped(line: Line): LibraryCode {
    return this.isForSignedOut(this.store.task(line.taskId)!, line) ? 'device_signed_out' : 'stopped';
  }

  private pause(stored: StoredTask, { why, about }: Hold): void {
    const paused = this.owner.pause(stored, why, about ?? null);
    this.notices.paused(paused);
    this.tellDevices(paused.threadId);
  }

  // Devices

  private tellDevices(threadId: string | null): void {
    if (threadId && this.deps.repo.getThread(threadId)) {
      this.deps.eventBus.publish({ threadId, type: 'schedule.updated', payload: {} });
    }
  }

  private tellRenamed(threadId: string): void {
    const thread: ThreadRecord = this.deps.repo.getThread(threadId)!;
    this.deps.eventBus.publish({ threadId, type: 'thread.updated', payload: { thread } });
  }

  private readonly log = (err: unknown): void => {
    this.deps.logger.warn('schedule_problem', { error: err instanceof Error ? err.message : String(err) });
  };
}
