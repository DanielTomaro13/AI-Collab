import type { RunCeiling } from '../../shared/access.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { LOCK_SCREEN, type LibraryCode } from '../../shared/library-words.js';
import { whyNotReady } from '../../shared/readiness.js';
import { isTextFile } from '../../shared/text-files.js';
import { PROVIDER_IDS, entriesOf, isBuiltIn, type AttachmentInput, type ProviderId } from '../../shared/types.js';
import {
  castLater,
  isNearlyUsedUp,
  type Cast,
  type Seat,
  type WorkflowProblem,
  type WorkflowState,
  type WorkflowView,
} from '../../shared/workflows.js';
import { currentWindows } from '../adapters/usage-readings.js';
import { removeAttachmentFiles, saveAttachments } from '../attachments.js';
import { RunConflictError } from '../db/repo.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { refusal } from '../library/refuse.js';
import { fileTextLimit } from '../orchestrator/attached-files.js';
import type { StartRunOptions } from '../orchestrator/engine.js';
import { listRoutableProviders, providerCanReceiveImages, type RoutableProvider } from '../orchestrator/router.js';
import { answersOf, isSameSeat, whyNoAnswer, type Answer } from './answers.js';
import type { WorkflowDeps } from './index.js';
import { worksAlone } from './linked-steps.js';
import { runOptions } from './run-options.js';
import { WorkflowStore, type StoredPlan, type Try, type Work } from './store.js';
import type { PlanToKeep, WorkflowRunner } from './types.js';
import { viewWorkflow } from './view.js';

/** Only while a workflow is at work: a part may wait for another answer, which nobody announces. */
const CHECK_INTERVAL_MS = 2000;
/** A part is asked for once more when it did not work, and then it is up to the user. */
const MAX_TRIES = 2;

const FINISHED = ['completed', 'completed_degraded', 'failed', 'aborted', 'interrupted'];

type EndListener = Parameters<WorkflowRunner['onEnd']>[0];

const keyOf = (work: Work, one: Try): string => `wf:${work.id}:${one.try}`;

const seatsOfPart = ({ plan, part }: Work): Seat[] => (plan.parts[part - 1] ?? []).map((i) => plan.seats[i]!);

/** One of the open seats of each step. A step counts once somebody has answered it. */
const onePerStep = (seats: readonly Seat[]): Seat[] =>
  seats.filter((seat, i) => seats.findIndex((other) => other.step === seat.step) === i);

/**
 * Takes each workflow through its parts. `check` looks at what is stored and does the next thing, so
 * that calling it more often changes nothing, and a restart at any moment is no different.
 */
export class Runner implements WorkflowRunner {
  private readonly store: WorkflowStore;
  private readonly listeners: EndListener[] = [];
  private running = false;
  private checking = false;
  private checkAgain = false;
  private stopWatching: (() => void) | null = null;

  constructor(private readonly deps: WorkflowDeps) {
    this.store = new WorkflowStore(deps.repo.db);
    deps.hooks.onRunComplete('workflows', () => this.checkSoon());
  }

  // ===========================================================================
  // What others ask of it
  // ===========================================================================

  start(): void {
    this.running = true;
    this.checkSoon();
  }

  stop(): void {
    this.running = false;
    this.watch(false);
  }

  onEnd(listener: EndListener): void {
    this.listeners.push(listener);
  }

  isBusy(threadId: string): boolean {
    return this.store.open(threadId)?.state === 'working';
  }

  view(threadId: string): WorkflowView[] {
    return this.store.ofThread(threadId).map((work) => this.viewOf(work));
  }

  begin(id: string, threadId: string, plan: PlanToKeep, attachments: AttachmentInput[] = []): WorkflowView {
    const { repo, config, clock } = this.deps;
    if (!repo.threadExists(threadId)) throw gone('This conversation is no longer there.');
    const known = this.store.find(id);
    if (known?.threadId === threadId) return this.viewOf(known);
    if (known) throw invalid('This workflow began in another conversation.');
    if (plan.parts.length === 0) throw refusal('nobody_ready', 422);
    this.assertFree(threadId);
    const active = repo.getActiveRun(threadId);
    if (active) throw new RunConflictError(active);

    const question = applySecretGuardToStoredText(plan.question, config.secretGuardMode);
    const saved = saveAttachments(config.paths.attachmentsDir, attachments, {
      secretGuardMode: config.secretGuardMode,
      maxTextBytes: fileTextLimit(config.contextBudgetTokens),
    });
    const notices = [...(question.notice ? [question.notice] : []), ...saved.notices];
    const stored: StoredPlan = { ...plan, question: question.text, files: { attachments: saved.attachments, notices } };
    try {
      repo.db.transaction(() => {
        this.endStuck(threadId);
        this.store.add(id, threadId, stored, clock.now());
      });
    } catch (err) {
      removeAttachmentFiles(saved.attachments.map((file) => file.storagePath));
      throw err;
    }
    const work = this.store.find(id)!;
    this.announce(work, 'working');
    this.checkSoon();
    return this.viewOf(work);
  }

  act(id: string, what: Parameters<WorkflowRunner['act']>[1]): WorkflowView {
    const work = this.store.find(id);
    if (!work) throw gone('This workflow is no longer there.');
    if (what.do === 'stop') this.stopWork(work);
    else this.goOnFrom(work, what.part, what.agent);
    return this.viewOf(this.store.find(id)!);
  }

  checkSoon(): void {
    void this.check();
  }

  // ===========================================================================
  // What the user taps
  // ===========================================================================

  private stopWork(work: Work): void {
    if (work.state !== 'working' && work.state !== 'stuck') return;
    const last = this.store.tries(work.id).at(-1);
    const isWriting = work.state === 'working' && (last?.state === 'running' || last?.state === 'starting');
    if (last && isWriting) this.store.endTry(work.id, last, 'stopped');
    this.end(work, 'stopped', { code: 'stopped' });
    if (last?.runId && isWriting) this.stopRun(last.runId);
  }

  /** This part and all after it once more. Where the workflow is stuck, what is done of the part stays. */
  private goOnFrom(work: Work, part: number, agent?: ProviderId): void {
    const { id, threadId, plan } = work;
    if (plan.task) throw invalid('A scheduled task starts again as a whole.');
    if (work.state === 'working') throw refusal('still_working', 409, { title: plan.title });
    if (part > work.part) throw invalid('This step has not begun yet.');
    this.deps.repo.db.transaction(() => {
      this.assertFree(threadId, id);
      this.endStuck(threadId, id);
      if (work.state !== 'stuck' || part !== work.part) this.store.forget(id, part);
      this.store.move(id, 'working', { part });
      const done = answersOf(this.deps.repo, this.store.tries(id));
      const open = seatsOfPart({ ...work, part }).filter((seat) => !done.some(({ step }) => step === seat.step));
      this.store.addTry(id, part, agent ? withAgent(open, agent) : open, { fresh: true, now: this.deps.clock.now() });
    });
    this.announce(work, 'working');
    this.checkSoon();
  }

  /** One workflow at a time is at work in a conversation. */
  private assertFree(threadId: string, except?: string): void {
    const open = this.store.open(threadId);
    if (open?.state === 'working' && open.id !== except) {
      throw refusal('still_working', 409, { title: open.plan.title });
    }
  }

  /** Whoever begins something else does not go on with the one that waits. */
  private endStuck(threadId: string, except?: string): void {
    const open = this.store.open(threadId);
    if (open?.state === 'stuck' && open.id !== except) this.end(open, 'stopped', { code: 'stopped' });
  }

  // ===========================================================================
  // Going on
  // ===========================================================================

  private async check(): Promise<void> {
    if (!this.running || this.store.isClosed) return;
    this.checkAgain = true;
    if (this.checking) return;
    this.checking = true;
    let isAtWork = true;
    try {
      while (this.checkAgain && this.running) {
        this.checkAgain = false;
        for (const id of this.store.working()) await this.attend(id);
      }
      isAtWork = !this.store.isClosed && this.store.working().length > 0;
    } catch (err) {
      this.logFailure(err);
    } finally {
      this.checking = false;
    }
    this.watch(isAtWork);
  }

  /** What goes wrong with one workflow does not hold up the others. It is looked at again. */
  private async attend(id: string): Promise<void> {
    try {
      while (this.running && !this.store.isClosed && (await this.step(id)));
    } catch (err) {
      this.logFailure(err);
    }
  }

  private watch(isAtWork: boolean): void {
    if (isAtWork && this.running) {
      this.stopWatching ??= this.deps.clock.every(CHECK_INTERVAL_MS, () => this.checkSoon());
      return;
    }
    this.stopWatching?.();
    this.stopWatching = null;
  }

  /** Does the next thing for this workflow. False when there is nothing to do for now. */
  private async step(id: string): Promise<boolean> {
    const work = this.store.find(id);
    if (!work || work.state !== 'working' || this.deps.engine.isDeleting(work.threadId)) return false;
    const tries = this.store.tries(id);
    const last = tries.findLast((one) => one.part === work.part);
    if (!last) return this.beginPart(work, tries);
    if (last.state === 'starting') return this.startRun(work, last, tries);
    if (last.state === 'running') return this.takeEnd(work, last);
    return this.goOn(work, tries, last);
  }

  private async beginPart(work: Work, tries: readonly Try[]): Promise<boolean> {
    let seats = seatsOfPart(work);
    const { task } = work.plan;
    // Before the first part, whoever begins the task has looked at this.
    if (task && work.part > 1 && seats.some(({ agent }) => !this.hasRoom(work, agent))) {
      const spare = (await this.whoCan(work)).filter((agent) => !seats.some((seat) => seat.agent === agent));
      if (!this.isAsBefore(work, tries)) return true;
      const steps = onePerStep(seats);
      seats = seats.flatMap((seat) => {
        const agent = this.hasRoom(work, seat.agent) ? seat.agent : spare.shift();
        return agent ? [{ ...seat, agent }] : [];
      });
      if (steps.some(({ step }) => !seats.some((seat) => seat.step === step))) {
        return this.end(work, 'gaps', { code: 'left_for_you' });
      }
    }
    return this.addTry(work, seats, tries);
  }

  private async startRun(work: Work, one: Try, tries: readonly Try[]): Promise<boolean> {
    const { repo, engine } = this.deps;
    // The app was stopped right after this run had started.
    const started = repo.getRunByIdempotencyKey(work.threadId, keyOf(work, one));
    if (started) return this.hasRun(work, one, started.id);
    if (this.isTooLate(work)) return this.endLate(work, tries);

    const agents = one.seats.map(({ agent }) => agent);
    const options: StartRunOptions = {
      ...runOptions(work, one, { answers: answersOf(repo, tries), runIds: this.store.runIds(work.id) }),
      idempotencyKey: keyOf(work, one),
    };
    options.extras!.ceiling = this.ceilingNow(work);
    options.extras!.neverPaid = Boolean(work.plan.task) || !agents.some((agent) => this.isPaid(agent));
    let runId: string;
    try {
      runId = (await engine.startRun(options)).run.id;
    } catch (err) {
      if (isNotYet(err) || !repo.threadExists(work.threadId)) return false;
      if (this.store.isClosed) return false;
      this.deps.logger.info('workflow_part_refused', { workflowId: work.id, part: one.part, reason: messageOf(err) });
      this.store.endTry(work.id, one, (await this.problemOf(agents[0]!)).code);
      return true;
    }
    this.hasRun(work, one, runId);
    // It was stopped, or begun again, while the run was on its way.
    const now = this.store.tries(work.id).find((other) => other.try === one.try);
    if (now?.state !== 'running') this.stopRun(runId);
    return true;
  }

  /** What was allowed in one folder says nothing about another one that was chosen meanwhile. */
  private ceilingNow({ threadId, plan }: Work): RunCeiling {
    const { ceiling, projectId } = plan;
    if (projectId === undefined || this.deps.repo.getThread(threadId)?.workspaceId === projectId) return ceiling;
    return Object.fromEntries(
      entriesOf(ceiling).map(([agent, most]) => [agent, { ...most, files: false, changes: false }]),
    );
  }

  private hasRun(work: Work, one: Try, runId: string): true {
    const reads = work.plan.steps[one.seats[0]!.step - 1]!.reads;
    this.store.hasRun(work.id, one, runId, reads === 'conversation' ? [] : this.shortenedResults(runId));
    this.announce(work, 'working');
    return true;
  }

  private takeEnd(work: Work, one: Try): boolean {
    const run = one.runId ? this.deps.repo.getRun(one.runId) : undefined;
    if (run && !FINISHED.includes(run.status)) return false;
    let why: LibraryCode | null = null;
    if (!run || run.status === 'interrupted') why = 'cut_off';
    else if (run.status === 'aborted') why = run.errorMessage === 'server_shutdown' ? 'cut_off' : 'stopped';
    else if (run.status === 'failed') why = 'agent_failed';
    this.store.endTry(work.id, one, why);
    return true;
  }

  /** The newest try of the part is over: on to the next part, once more, or up to the user. */
  private async goOn(work: Work, tries: readonly Try[], last: Try): Promise<boolean> {
    if (last.why === 'stopped') return this.end(work, 'stopped', { code: 'stopped' });
    const { repo } = this.deps;
    const answers = answersOf(repo, tries);
    const open = seatsOfPart(work).filter((seat) => !answers.some((answer) => isSameSeat(answer, seat)));
    const unanswered = open.filter((seat) => !answers.some(({ step }) => step === seat.step));
    // The only one at this step was stopped by itself. Nobody else begins with it unasked.
    const wasStopped = ({ step }: Seat) =>
      last.seats.some((seat) => seat.step === step && whyNoAnswer(repo, last, seat.agent) === 'stopped');
    if (last.why !== 'cut_off' && unanswered.some(wasStopped)) return this.end(work, 'stopped', { code: 'stopped' });

    const ofPart = tries.filter((one) => one.part === work.part);
    const counted = ofPart.slice(Math.max(0, ofPart.findLastIndex((one) => one.fresh)));
    if (last.why === 'cut_off' && open.length > 0) {
      const asked = (seat: Seat) => ofPart.flatMap((one) => one.seats).findLast((one) => isSameSeat(one, seat)) ?? seat;
      const timesCut = counted.filter((one) => one.why === 'cut_off').length;
      if (timesCut < MAX_TRIES) return this.addTry(work, open.map(asked), tries);
      if (unanswered.length > 0) return this.giveUp(work, { code: 'cut_off' });
    }
    if (unanswered.length === 0) return this.finishPart(work, tries, answers);

    const able = await this.whoCan(work);
    const next: Seat[] = [];
    for (const seat of onePerStep(unanswered)) {
      const failed = counted
        .filter((one) => one.why !== 'cut_off')
        .flatMap((one) => one.seats.filter(({ step }) => step === seat.step).map(({ agent }) => ({ agent, one })));
      const times = new Set(failed.map(({ one }) => one.try)).size;
      const others = this.standIns(work, seat, able, answers).filter((agent) => !failed.some((f) => f.agent === agent));
      const latest = failed.at(-1);
      const agent = pickFor(seat, latest?.agent, others, able, next);
      if (latest && (times >= MAX_TRIES || agent === null)) {
        const why = whyNoAnswer(repo, latest.one, latest.agent) ?? 'agent_failed';
        const problem = await this.problemOf(latest.agent, why);
        if (!this.isAsBefore(work, tries)) return true;
        return this.giveUp(work, { ...problem, ...(others[0] ? { next: others[0] } : {}) });
      }
      if (agent && agent !== 'later') next.push({ ...seat, agent });
    }
    return this.isAsBefore(work, tries) ? this.addTry(work, next, tries) : true;
  }

  private addTry(work: Work, seats: readonly Seat[], tries: readonly Try[]): boolean {
    if (this.isTooLate(work)) return this.endLate(work, tries);
    const asked = tries.reduce((sum, one) => sum + one.seats.length, seats.length);
    if (asked > (work.plan.task?.questions ?? Infinity)) return this.end(work, 'gaps', { code: 'daily_limit' });
    this.store.addTry(work.id, work.part, seats, { now: this.deps.clock.now() });
    return true;
  }

  private async finishPart(work: Work, tries: readonly Try[], answers: readonly Answer[]): Promise<boolean> {
    const { plan, part } = work;
    if (part >= plan.parts.length) return this.end(work, 'done');
    const cast = await this.castRest(work, answers);
    if (!this.isAsBefore(work, tries)) return true;
    this.store.move(work.id, 'working', { part: part + 1, ...(cast ? { plan: { ...plan, ...cast } } : {}) });
    this.announce(work, 'working');
    return true;
  }

  /** A stand-in finishes what it wrote, and somebody else checks it. Null when nobody changes. */
  private async castRest(work: Work, answers: readonly Answer[]): Promise<Cast | null> {
    const { plan, part } = work;
    // Who can answer is only looked up when somebody else has to take a later step.
    if (!castLater(plan, part, answers, PROVIDER_IDS)) return null;
    const isReplaced = (agent: ProviderId) =>
      plan.seats.some((seat) => seat.agent === agent && answers.some((one) => isSameSeat(one, seat) && one.agent !== agent));
    const able = takingPartFirst(plan, this.withoutStrangers(work, await this.whoCan(work)));
    return castLater(plan, part, answers, [...able.filter((agent) => !isReplaced(agent)), ...able.filter(isReplaced)]);
  }

  /** Nobody is there for a scheduled task, so it ends where another workflow waits for the user. */
  private giveUp(work: Work, problem: NonNullable<Work['problem']>): false {
    if (work.plan.task) return this.end(work, 'gaps', problem);
    this.store.move(work.id, 'stuck', { problem });
    this.announce(work, 'stuck');
    this.tell(work, LOCK_SCREEN.workflowStuck);
    return false;
  }

  private end(work: Work, state: 'done' | 'gaps' | 'stopped', problem: WorkflowProblem | null = null): false {
    this.store.move(work.id, state, { problem, finishedAt: this.deps.clock.now() });
    this.announce(work, state);
    // Whoever keeps the time of a task tells of it as well.
    if (state === 'done' && !work.plan.task) this.tell(work, LOCK_SCREEN.workflowReady);
    const asked = this.store
      .runIds(work.id)
      .flatMap((runId) => this.deps.repo.listMessagesByRun(runId))
      .filter((message) => message.role === 'assistant').length;
    for (const listener of this.listeners) {
      try {
        listener(work.id, state, problem?.code ?? null, asked);
      } catch (err) {
        this.logFailure(err);
      }
    }
    return false;
  }

  // ===========================================================================
  // Who can take a part
  // ===========================================================================

  /** Whoever can answer now without costing anything that the user did not choose. */
  private async whoCan(work: Work): Promise<ProviderId[]> {
    const { adapters } = this.deps;
    const { task, seats, files, onlyFour } = work.plan;
    const hasPictures = files?.attachments.some((file) => !isTextFile(file)) ?? false;
    const chosen = (agent: ProviderId) => !task && seats.some((seat) => seat.agent === agent);
    const named = [...seats.map((seat) => seat.agent), ...(task?.who ?? [])];
    const canDo = ({ id, health }: RoutableProvider): boolean =>
      (!this.isPaid(id) || chosen(id)) &&
      (!hasPictures || providerCanReceiveImages(health, adapters, !this.isPaid(id)));
    // Whoever begins a task has decided already who may step in.
    const ready = await listRoutableProviders(adapters, null, named, task || onlyFour ? undefined : 'stand-in', canDo);
    return ready
      .filter(({ id }) => !task || (task.who.includes(id) && this.hasRoom(work, id)))
      .filter(canDo)
      .map(({ id }) => id);
  }

  /** The four come first, and whoever wrote what this step looks at comes last. */
  private standIns(work: Work, seat: Seat, able: readonly ProviderId[], answers: readonly Answer[]): ProviderId[] {
    const { who } = work.plan.steps[seat.step - 1]!;
    const not = typeof who === 'object' && 'not' in who ? who.not : [];
    const isAuthor = (agent: ProviderId) => answers.some((one) => not.includes(one.step) && one.agent === agent);
    const inOrder = takingPartFirst(work.plan, this.withoutStrangers(work, able, [seat]));
    const fourFirst = [...inOrder.filter(isBuiltIn), ...inOrder.filter((agent) => !isBuiltIn(agent))];
    return [...fourFirst.filter((agent) => !isAuthor(agent)), ...fourFirst.filter(isAuthor)];
  }

  /**
   * Who may take over seats that were somebody else's. Of the linked AIs only own computers, because nobody has agreed
   * to what more a company costs. What was given to a linked AI stays with those that have a seat in this workflow.
   */
  private withoutStrangers({ plan }: Work, able: readonly ProviderId[], seats: readonly Seat[] = plan.seats): ProviderId[] {
    const isKept = ({ step, agent }: Seat) => !isBuiltIn(agent) && (!plan.task || plan.steps[step - 1]!.who === agent);
    const takesPart = (agent: ProviderId) => plan.seats.some((seat) => seat.agent === agent);
    const isOnlyForThem = seats.some(isKept);
    return able.filter((agent) => (isBuiltIn(agent) || worksAlone(this.deps.adapters.linkedOf(agent))) && (!isOnlyForThem || takesPart(agent)));
  }

  private hasRoom({ plan }: Work, agent: ProviderId): boolean {
    const now = this.deps.clock.now();
    return plan.task?.anyway === true || !isNearlyUsedUp(currentWindows(this.deps.repo.listUsageWindows(agent), now), now);
  }

  private isPaid(agent: ProviderId): boolean {
    return this.deps.adapters.costsMoney(agent);
  }

  private isTooLate({ plan }: Work): boolean {
    return plan.task !== undefined && this.deps.clock.now() > plan.task.endBy;
  }

  /** Nothing of a scheduled task begins after its time, so that it is not still at work in the evening. */
  private endLate(work: Work, tries: readonly Try[]): false {
    return this.end(work, 'gaps', { code: tries.at(-1)?.why === 'cut_off' ? 'cut_off' : 'busy' });
  }

  /** Why this agent cannot go on now. `why` counts when it could answer again. */
  private async problemOf(agent: ProviderId, why: LibraryCode = 'agent_failed'): Promise<WorkflowProblem> {
    const reason = whyNotReady(await this.deps.adapters.getHealth(agent, true));
    if (reason?.why === 'limit') return { code: 'limit', agent, ...(reason.untilMs ? { untilMs: reason.untilMs } : {}) };
    return { code: reason?.why === 'login' ? 'signed_out' : why, agent };
  }

  // ===========================================================================
  // Small things
  // ===========================================================================

  /** Whether nobody has stopped it or gone on elsewhere while something was looked up. */
  private isAsBefore(work: Work, tries: readonly Try[]): boolean {
    const now = this.store.find(work.id);
    const last = this.store.tries(work.id).at(-1);
    return now?.state === 'working' && now.part === work.part && last?.try === tries.at(-1)?.try && this.running;
  }

  private viewOf(work: Work): WorkflowView {
    const { store } = this;
    const [tries, oldTries, runIds] = [store.tries(work.id), store.oldTries(work.id), store.runIds(work.id)];
    return viewWorkflow({ repo: this.deps.repo, work, tries, oldTries, runIds });
  }

  private shortenedResults(runId: string): string[] {
    try {
      return this.deps.engine.shortenedResults(runId);
    } catch (err) {
      this.logFailure(err);
      return [];
    }
  }

  private stopRun(runId: string): void {
    void this.deps.engine.stopRun(runId).catch((err: unknown) => this.logFailure(err));
  }

  /** Says only that something changed. The texts stay out of the stored events. */
  private announce({ id, threadId }: Work, state: WorkflowState): void {
    this.deps.eventBus.publish({ threadId, type: 'workflow.updated', payload: { id, state } });
  }

  private tell({ threadId }: Work, sentence: string): void {
    void this.deps.push.tell(threadId, sentence).catch(() => {
      // The conversation shows it all the same.
    });
  }

  private logFailure(err: unknown): void {
    this.deps.logger.warn('workflow_check_failed', { reason: messageOf(err) });
  }
}

/** The user has seen their names. */
const takingPartFirst = ({ seats }: Cast, able: readonly ProviderId[]): ProviderId[] => {
  const takesPart = (agent: ProviderId) => seats.some((seat) => seat.agent === agent);
  return [...able.filter(takesPart), ...able.filter((agent) => !takesPart(agent))];
};

/** The agent that the user chose takes the first open seat, and does nothing else in the same run. */
function withAgent(open: readonly Seat[], agent: ProviderId): Seat[] {
  const [first, ...rest] = open;
  if (!first) return [];
  return [{ ...first, agent }, ...rest.filter((seat) => seat.step !== first.step && seat.agent !== agent)];
}

/**
 * Who takes this seat next: whoever it was meant for, and then somebody else. With nobody else the
 * same agent tries once more. Null when nobody can, `later` when whoever could is busy with another
 * step of the same run.
 */
function pickFor(
  seat: Seat,
  failed: ProviderId | undefined,
  others: readonly ProviderId[],
  able: readonly ProviderId[],
  taken: readonly Seat[],
): ProviderId | 'later' | null {
  const isFree = (agent: ProviderId) => !taken.some((other) => other.agent === agent);
  const candidates = failed === undefined ? [seat.agent] : others.length > 0 ? others : able.filter((agent) => agent === failed);
  if (candidates.length === 0) return null;
  return candidates.find(isFree) ?? 'later';
}

/** Another answer is being written there, or the app is stopping. Neither says anything about the agent. */
const isNotYet = (err: unknown): boolean =>
  err instanceof RunConflictError || (err instanceof AppError && err.status === 503);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const gone = (message: string): AppError => new AppError({ code: ERROR_CODES.NOT_FOUND, message, status: 404 });

const invalid = (message: string): AppError => new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 422 });
