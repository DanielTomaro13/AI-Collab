import { inBoth, underCeiling, type RunCeiling } from '../../shared/access.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { LibraryCode, WordFacts } from '../../shared/library-words.js';
import { NEED_WORDS, nextTimes, SCHEDULE_LIMITS, type ProblemFacts, type ScheduledTask } from '../../shared/schedules.js';
import { entriesOf, type LinkedId, type ThreadRecord } from '../../shared/types.js';
import { agentName, nameAgents } from '../../shared/wording.js';
import { workflowProblem } from '../../shared/workflows.js';
import { ConnectionStore } from '../connections/store.js';
import { applySecretGuardToStoredText } from '../hooks/secret-guard.js';
import { refusal } from '../library/refuse.js';
import { assertLinked } from '../linked/check.js';
import { isFree } from '../linked/money.js';
import { isWithMachine } from '../machines/apart.js';
import { worksAlone } from '../workflows/linked-steps.js';
import { linkedIn, whereOf, type Hold, type StartGate } from './gate.js';
import type { ScheduleDeps } from './index.js';
import { newLine, type Line, type ScheduleStore, type StoredTask } from './store.js';
import type { AskingDevice, DoNow, SaveSchedule, WishChange } from './types.js';

const MINUTE = 60_000;

const refuse = (message: string): AppError => new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message, status: 422 });

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether a task asks for the same access as before. Its words and its times may be others. */
const usesTheSame = (a: ScheduledTask, b: ScheduledTask): boolean =>
  isSame([a.web, a.projectId, a.who, a.needs, a.connections], [b.web, b.projectId, b.who, b.needs, b.connections]);

const belongsTo = ({ sessionId, label }: AskingDevice): Pick<StoredTask, 'onSessionId' | 'onDevice'> => ({
  onSessionId: sessionId,
  onDevice: label,
});

const NOBODYS = belongsTo({ sessionId: null, label: null });

/** What both allow, for each agent. */
function lowerOf(some: RunCeiling, others: RunCeiling): RunCeiling {
  return Object.fromEntries(
    entriesOf(some).flatMap(([agent, access]) => {
      const most = others[agent];
      const tools = inBoth(access.tools, most?.tools);
      return most ? [[agent, { ...underCeiling(access, most), ...(tools.length > 0 ? { tools } : {}) }]] : [];
    }),
  );
}

/** What the owner agreed to before, as far as it is about the folder that the task reads now. */
function agreedBefore({ projectId }: ScheduledTask, before?: StoredTask): RunCeiling {
  const { ceiling, task } = before ?? {};
  if (!ceiling || projectId === null || projectId === task!.projectId) return ceiling ?? {};
  return Object.fromEntries(entriesOf(ceiling).map(([agent, access]) => [agent, { ...access, files: false }]));
}

/** What the owner does with tasks. Each of these runs inside of one transaction. */
export class OwnerActs {
  private readonly connections: ConnectionStore;

  constructor(
    private readonly deps: ScheduleDeps,
    private readonly store: ScheduleStore,
    private readonly gate: StartGate,
  ) {
    this.connections = new ConnectionStore(deps.repo.db);
  }

  get(id: string): StoredTask {
    const stored = this.store.task(id);
    if (!stored) throw refusal('gone', 404);
    return stored;
  }

  save(id: string, change: SaveSchedule, device: AskingDevice): StoredTask {
    const now = this.deps.clock.now();
    const before = this.store.task(id);
    if (!before && change.basedOn !== undefined) throw refusal('gone', 404);
    const task = this.guard(change.task);
    // Without a connection nobody has to say yes before a try.
    const willTry = change.tryIt === true && !change.on && task.connections !== undefined;
    // One that names somebody who was removed can still be switched off.
    const known = change.on || willTry ? [] : linkedIn(before?.task ?? { who: [] });
    this.assertDoTasks(linkedIn(task).filter((id) => !known.includes(id)));
    const ceiling = this.ceilingFor(task, { ...change, on: change.on || willTry }, before);
    const stored = before ?? this.emptyTask(id, change.from ?? null, now);
    const next: StoredTask = {
      ...stored,
      task,
      ceiling,
      ...this.stateAfter(change.on, before),
    };
    const isAlreadyOn = before?.state === 'on' && !this.store.state().all_paused;
    const isAsBefore = before && isSame([before.task, before.ceiling, before.state], [task, ceiling, next.state]);
    const needsYes = (change.on || willTry) && !this.isAgreed(next, before);
    if (isAsBefore && !needsYes && (isAlreadyOn || !change.on)) return before;
    if (before && before.updatedAt !== change.basedOn) throw refusal('changed_elsewhere', 409);
    this.assertRoom(before, change.on);
    const saved = this.store.putTask(this.touched(next, device, now, stored));
    if (before) this.renameConversation(before, task.title);
    this.takeAway(before, task);
    if (change.on) return this.switchOn(saved, before, now, change, device);
    if (willTry) this.agree(saved, before, change.permit, device);
    return this.switchOff(this.get(id), before);
  }

  /** The device that switched it on is there again under another session. */
  goOnFor(id: string, device: AskingDevice): StoredTask {
    const now = this.deps.clock.now();
    const before = this.get(id);
    const next = this.touched({ ...before, ...this.stateAfter(true) }, device, now);
    if (before.state === 'on') return this.store.putTask(next);
    // Put away while the task was paused. Only the owner begins a new one.
    if (!this.hasConversation(before)) return this.pause(before, 'conversation_gone');
    this.assertRoom(before, true);
    if (this.store.state().all_paused) return this.store.putTask(next);
    return this.switchOn(next, before, now, { keepsSettings: true }, device);
  }

  doNow(id: string, { id: tapId, dueAt, anyway = false }: DoNow, device: AskingDevice): StoredTask {
    const now = this.deps.clock.now();
    const stored = this.get(id);
    if (this.store.lineOfTap(tapId)) return stored;
    if (stored.task.connections && (this.isYesOver(stored) || !this.hasConversation(stored))) throw needsNewYes();
    const lines = this.store.lines(id);
    if (lines.some(({ state }) => state === 'running')) throw refusal('still_working', 409, { title: stored.task.title });
    const waiting = lines.find(({ state }) => state === 'waiting');
    const line = waiting ?? (dueAt === undefined ? newLine(id, now, { state: 'waiting' }) : this.takeOver(lines, dueAt));
    this.store.putLine({
      ...line,
      state: 'waiting',
      // What went wrong before is no reason why it comes later
      why: line.state === 'failed' ? null : line.why,
      byHand: true,
      tapId,
      askedBy: device.sessionId,
      anyway: line.anyway || anyway,
      lateUntil: now + stored.task.usefulMinutes * MINUTE,
      starts: 0,
      finishedAt: null,
      seenAt: null,
    });
    return this.withConversation(stored);
  }

  wish(id: string, change: WishChange, device: AskingDevice): StoredTask {
    const stored = this.get(id);
    const wishes = 'add' in change ? this.withWish(stored.wishes, change.add) : stored.wishes.filter((one) => one !== change.remove);
    if (isSame(wishes, stored.wishes)) return stored;
    return this.store.putTask(this.touched({ ...stored, wishes }, device, this.deps.clock.now()));
  }

  /** Its conversation stays, without the connections that the owner let the task use there. */
  remove(id: string): void {
    this.takeAway(this.store.task(id), {});
    this.store.removeTask(id);
  }

  /** What the owner did not ask for. It is news until they have seen why. */
  pause(stored: StoredTask, why: LibraryCode, about: ProblemFacts | null = null): StoredTask {
    this.dropWaiting(stored.id, { why, ...(about ? { about } : {}) });
    // It does not go on with its device, because a yes ends with it.
    const waitsForYes = why === 'device_signed_out' && stored.task.connections !== undefined;
    return this.store.putTask({
      ...stored,
      state: 'paused',
      why,
      about: waitsForYes ? { need: 'connection' } : about,
      nextDueAt: null,
      newsAt: this.deps.clock.now(),
    });
  }

  /** They stay on, so that a task which was paused before does not go on with the others. */
  pauseAll(): void {
    this.store.pauseAll(true);
    for (const stored of this.store.tasks()) {
      this.dropWaiting(stored.id, { why: 'paused_by_you' });
      if (stored.state === 'on') this.store.putTask({ ...stored, nextDueAt: null });
    }
  }

  goOnWithAll(): void {
    if (!this.store.state().all_paused) return;
    this.store.pauseAll(false);
    const now = this.deps.clock.now();
    for (const stored of this.store.tasks().filter(({ state }) => state === 'on')) {
      const [nextDueAt] = nextTimes(stored.task.rule, stored.task.zone, now, 1);
      this.store.putTask({ ...stored, nextDueAt: nextDueAt ?? null, ...(nextDueAt ? {} : { state: 'off' }) });
    }
  }

  /** `old`: where the task has been so far. The connections that it uses there go along with it. */
  createConversation(
    { title, webAccess, workspaceId }: Pick<ThreadRecord, 'title' | 'webAccess' | 'workspaceId'>,
    { connections }: ScheduledTask,
    old?: ThreadRecord,
  ): ThreadRecord {
    const { id } = this.deps.repo.createThread({ title, webAccess, workspaceId });
    if (old) this.connections.moveOn(old.id, id, connections);
    return this.deps.repo.getThread(id)!;
  }

  private emptyTask(id: string, fromId: string | null, now: number): StoredTask {
    return {
      id,
      fromId,
      task: {} as ScheduledTask,
      wishes: [],
      ceiling: null,
      state: 'off',
      why: null,
      about: null,
      newsAt: null,
      failures: 0,
      nextDueAt: null,
      threadId: null,
      onSessionId: null,
      onDevice: null,
      onAt: null,
      createdAt: now,
      updatedAt: 0,
    };
  }

  /**
   * A version of its own for each change of the owner, also when the clock stands still. Whoever changes it has seen it,
   * and the task goes with their device. One that uses connections stays with the device that gave the yes, and is
   * nobody's until there is one.
   */
  private touched(stored: StoredTask, device: AskingDevice, now: number, before = stored): StoredTask {
    const { onSessionId, onDevice } = before.task.connections ? before : NOBODYS;
    return {
      ...stored,
      ...(stored.task.connections ? { onSessionId, onDevice } : belongsTo(device)),
      newsAt: null,
      updatedAt: Math.max(now, stored.updatedAt + 1),
    };
  }

  private stateAfter(on: boolean, before?: StoredTask): Pick<StoredTask, 'state' | 'why' | 'about'> {
    if (on) return { state: 'on', why: null, about: null };
    if (before?.state === 'on') return { state: 'paused', why: 'paused_by_you' satisfies LibraryCode, about: null };
    return { state: before?.state ?? 'off', why: before?.why ?? null, about: before?.about ?? null };
  }

  /**
   * What is allowed never grows without the owner seeing it: it is what the screen said, or what it was. With connections
   * it grows only when the task is switched on, because that is what the owner says yes to.
   */
  private ceilingFor(task: ScheduledTask, { ceiling, on }: SaveSchedule, before?: StoredTask): RunCeiling | null {
    if (ceiling) {
      const shown = this.gate.ceilingOf(task, ceiling);
      return on || !task.connections ? shown : lowerOf(shown, agreedBefore(task, before));
    }
    const same = before?.ceiling && usesTheSame(task, before.task);
    const isSeen = same && (!task.connections || before.state === 'on');
    if (on && !isSeen) throw refuse('Look at what this task may do, then switch it on again.');
    return same ? before.ceiling : null;
  }

  /** `keepsSettings` leaves the switches of the conversation as they are, because no sheet was open that shows them. */
  private switchOn(
    stored: StoredTask,
    before: StoredTask | undefined,
    now: number,
    { permit, keepsSettings = false }: Pick<SaveSchedule, 'permit'> & { keepsSettings?: boolean },
    device: AskingDevice,
  ): StoredTask {
    const { task } = stored;
    const [nextDueAt] = nextTimes(task.rule, task.zone, now, 1);
    if (!nextDueAt) throw refuse('This time is over. Choose another one.');
    const wasOn = before?.state === 'on';
    const placed = this.agree(stored, before, permit, device);
    if (this.store.state().all_paused) this.pauseOthers(stored.id);
    return this.store.putTask({
      ...(keepsSettings ? placed : this.withSettings(placed)),
      nextDueAt,
      onAt: wasOn ? before.onAt : now,
      ...(wasOn ? {} : { failures: 0 }),
    });
  }

  /** The task as it is about to run, in its conversation, with the yes of the owner where it takes one. */
  private agree(
    stored: StoredTask,
    before: StoredTask | undefined,
    permit: SaveSchedule['permit'],
    device: AskingDevice,
  ): StoredTask {
    const { task, ceiling } = stored;
    const allowed = this.gate.whoMay(task, whereOf(task), ceiling ?? {});
    if ('why' in allowed) throw task.connections && allowed.about?.need === 'connection' ? cannotUse() : refuseFor(allowed);
    const isAgreed = this.isAgreed(stored, before);
    if (!isAgreed && !permit) throw cannotUse();
    const threadId = this.hasConversation(stored) ? stored.threadId : null;
    const connect = isAgreed ? undefined : permit!({ ceiling: ceiling!, projectId: task.projectId, threadId });
    const placed = this.withConversation(connect ? this.store.putTask({ ...stored, ...belongsTo(device) }) : stored);
    connect?.(placed.threadId!);
    return placed;
  }

  /**
   * Whether the owner said yes to all of this before, and that yes still counts. Switching on takes a yes of its own. So
   * does a connection that was switched off in the conversation meanwhile, and a new conversation in place of one that
   * was put away.
   */
  private isAgreed({ task, ceiling, state }: StoredTask, before?: StoredTask): boolean {
    if (!task.connections) return true;
    if (!before || this.isYesOver(before) || !this.hasConversation(before)) return false;
    if (state === 'on' && before.state !== 'on') return false;
    const isOnThere = this.connections.onIn(before.threadId!);
    return task.connections.every((id) => Object.hasOwn(isOnThere, id)) && isSame(lowerOf(ceiling!, agreedBefore(task, before)), ceiling);
  }

  /** The yes to connections ends with the device that gave it, whichever one has changed the task since. */
  private isYesOver({ task, onSessionId }: StoredTask): boolean {
    return task.connections !== undefined && (onSessionId === null || this.gate.isSignedOut(onSessionId));
  }

  /** What the task does not use any more is off in its conversation too. */
  private takeAway(before: StoredTask | undefined, { connections = [] }: Pick<ScheduledTask, 'connections'>): void {
    if (!before?.threadId) return;
    for (const id of before.task.connections ?? []) {
      if (!connections.includes(id)) this.connections.switchOff(before.threadId, id);
    }
  }

  private switchOff(stored: StoredTask, before?: StoredTask): StoredTask {
    if (before?.state === 'on') this.dropWaiting(stored.id, { why: 'paused_by_you' });
    return this.store.putTask(this.withSettings({ ...stored, nextDueAt: null }));
  }

  /** One goes on while all others stay paused, so from now on each of them is paused by itself. */
  private pauseOthers(id: string): void {
    this.store.pauseAll(false);
    for (const other of this.store.tasks().filter((one) => one.id !== id && one.state === 'on')) {
      this.store.putTask({ ...other, state: 'paused', why: 'paused_by_you', nextDueAt: null });
    }
  }

  /** Nobody is there who could say yes to money, or see which network this is. */
  private assertDoTasks(ids: readonly LinkedId[]): void {
    const { adapters } = this.deps;
    assertLinked(adapters, ids);
    const cannot = ids.map((id) => adapters.linkedOf(id)!).filter((ai) => !worksAlone(ai));
    const companies = cannot.filter(({ place }) => place === 'company');
    const paid = companies.filter((ai) => !isFree(ai));
    const them = (paid.length > 0 ? paid : companies).map(({ id }) => id);
    if (them.length > 0) {
      const [answer, they] = them.length === 1 ? ['answers', 'it'] : ['answer', 'they'];
      throw refuse(`${nameAgents(them)} ${paid.length > 0 ? 'may cost money' : `${answer} at a company`}, so ${they} cannot do scheduled tasks.`);
    }
    const [only] = cannot;
    if (only) {
      throw refuse(`${only.name} does scheduled tasks only if this Mac never leaves your home network. You say so on your Mac with \`npm run ais\`.`);
    }
  }

  private assertRoom(before: StoredTask | undefined, on: boolean): void {
    const tasks = this.store.tasks();
    if (!before && tasks.length >= SCHEDULE_LIMITS.kept) {
      throw refuse(`You can keep ${SCHEDULE_LIMITS.kept} tasks. Delete one you do not need any more.`);
    }
    const others = tasks.filter(({ id, state }) => state === 'on' && id !== before?.id).length;
    if (on && others >= SCHEDULE_LIMITS.on) throw refusal('too_many_tasks', 422);
  }

  private hasConversation({ threadId, task }: StoredTask): boolean {
    const { repo } = this.deps;
    const thread = threadId ? repo.getThread(threadId) : undefined;
    if (!thread || thread.archived) return false;
    // Folders and connections never go together with a workspace.
    return !(task.projectId || task.connections) || !isWithMachine(repo.db, thread);
  }

  /** The conversation the results come to. One that was put away is not taken again. */
  private withConversation(stored: StoredTask): StoredTask {
    if (this.hasConversation(stored)) return stored;
    const { title, web: webAccess, projectId: workspaceId } = stored.task;
    const old = stored.threadId ? this.deps.repo.getThread(stored.threadId) : undefined;
    const { id } = this.createConversation({ title, webAccess, workspaceId }, stored.task, old);
    return this.store.putTask({ ...stored, threadId: id });
  }

  /** Unless the owner has given the conversation a name of its own. */
  private renameConversation({ task, threadId }: StoredTask, title: string): void {
    const thread = threadId ? this.deps.repo.getThread(threadId) : undefined;
    if (thread && title !== task.title && thread.title === task.title) this.change(thread.id, { title });
  }

  private change(threadId: string, patch: { title: string } | Pick<ThreadRecord, 'webAccess' | 'workspaceId'>): void {
    const thread = this.deps.repo.updateThread(threadId, patch)!;
    this.deps.eventBus.publish({ threadId, type: 'thread.updated', payload: { thread } });
  }

  /** Web search and folder are the switches of the conversation, set from the sheet of the task. */
  private withSettings(stored: StoredTask): StoredTask {
    const { web: webAccess, projectId: workspaceId } = stored.task;
    const thread = stored.threadId ? this.deps.repo.getThread(stored.threadId) : undefined;
    const isSet = !thread || (thread.webAccess === webAccess && thread.workspaceId === workspaceId);
    if (!isSet) this.change(thread.id, { webAccess, workspaceId });
    return stored;
  }

  /** What waited does not run any more. What it waited for stays the reason, where there was one. */
  private dropWaiting(taskId: string, { why, about }: Hold): void {
    const finishedAt = this.deps.clock.now();
    // Whoever pauses it means what they asked for themselves as well, and knows that it does not run.
    const isOwner = why === 'paused_by_you';
    const seenAt = isOwner ? finishedAt : null;
    for (const line of this.store.lines(taskId).filter(({ state, byHand }) => state === 'waiting' && (isOwner || !byHand))) {
      const reason = line.why ? { why: line.why, about: line.about } : { why, about: about ?? null };
      this.store.putLine({ ...line, ...reason, state: 'missed', finishedAt, seenAt });
    }
  }

  /** The newest time of a line that stands for several leaves it and gets one of its own. */
  private takeOver(lines: readonly Line[], dueAt: number): Line {
    const line = lines.find((one) => one.dueAt <= dueAt && one.lastDueAt >= dueAt);
    if (!line || (line.state !== 'missed' && line.state !== 'failed')) throw refusal('gone', 404);
    if (line.times === 1) return line;
    const { task } = this.get(line.taskId);
    const earlier = nextTimes(task.rule, task.zone, line.dueAt - 1, line.times).filter((time) => time < line.lastDueAt);
    this.store.putLine({ ...line, times: line.times - 1, lastDueAt: earlier.at(-1) ?? line.dueAt });
    return newLine(line.taskId, line.lastDueAt, { state: 'waiting', why: line.why });
  }

  private withWish(wishes: readonly string[], text: string): string[] {
    const wish = this.guardText(text.replace(/\s+/g, ' ').trim());
    if (wish.length > SCHEDULE_LIMITS.wishChars) throw refusal('too_long', 422, { max: SCHEDULE_LIMITS.wishChars });
    if (!wish || wishes.includes(wish)) return [...wishes];
    if (wishes.length >= SCHEDULE_LIMITS.wishes) {
      throw refuse(`A task can keep ${SCHEDULE_LIMITS.wishes} wishes. Take one back first.`);
    }
    return [...wishes, wish];
  }

  private guard(task: ScheduledTask): ScheduledTask {
    const { question, text } = SCHEDULE_LIMITS;
    if (task.question.length > question) throw refusal('too_long', 422, { max: question });
    if ([task, ...(task.steps ?? [])].some((one) => one.text.length > text)) throw refusal('too_long', 422, { max: text });
    const problem = task.steps && workflowProblem(task.steps);
    if (problem) throw refuse(problem);
    return {
      ...task,
      title: this.guardText(task.title),
      ask: this.guardText(task.ask),
      question: this.guardText(task.question),
      text: this.guardText(task.text),
      ...(task.steps
        ? { steps: task.steps.map((step) => ({ ...step, title: this.guardText(step.title), text: this.guardText(step.text) })) }
        : {}),
    };
  }

  private guardText(text: string): string {
    return applySecretGuardToStoredText(text, this.deps.config.secretGuardMode).text;
  }
}

const cannotUse = (): AppError =>
  refuse('This task cannot use its connection. It has to be on, with tools that run without asking. You choose them on your Mac.');

const needsNewYes = (): AppError =>
  refuse('It uses a connection, so it waits for a new yes from you. You say it where you change the task.');

function refuseFor({ why, about }: Hold): AppError {
  const facts: WordFacts = {
    ...(about?.need ? { need: NEED_WORDS[about.need] } : {}),
    ...(about?.agent ? { agent: agentName(about.agent) } : {}),
  };
  return why === 'folder_gone'
    ? new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message: 'This folder is not there any more. Choose another one.', status: 422, problem: why })
    : refusal(why, 422, facts);
}
