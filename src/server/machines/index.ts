import fs from 'node:fs';
import path from 'node:path';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import {
  WALL_WAYS, type MachineCode, type MachineNews, type MachineStep, type MachinesOverview, type MachineView, type MachineWait, type ProjectFound,
  type ProjectHere, type WallCheck,
} from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { ChangeResult, ChangeService } from '../changes/types.js';
import type { Clock } from '../clock.js';
import type { AppConfig } from '../config.js';
import { GatewayServer } from '../connections/gateway.js';
import type { DbClient } from '../db/client.js';
import type { Logger } from '../logger.js';
import { assertNothingElseUsed, needsMac } from './apart.js';
import { GONE_WORDS, MachineEnded, takenOut, WithoutMachine } from './ended.js';
import { dropGiven, dropOldGiven, giveAgain, keepGiven, sendGiven } from './given.js';
import { Holder, LOOKING, type Hold, type HolderDeps, type Woken } from './holder.js';
import { putIn } from './into.js';
import { madeDirOf, offersDelete, tidyMachines, tidyMade } from './keeper.js';
import { LineEnded, Refused, type MachineLine } from './line.js';
import { fetchMade } from './made.js';
import { placeFor } from './places/index.js';
import { PlaceTrouble, type Place } from './places/types.js';
import { NO_PROJECTS } from './project/none.js';
import type { CreateProject, Project, ProjectDeps, ProjectDoors, ToldProject } from './project/types.js';
import { isElsewhere, lowerSetup, readSetup, shownSetup, writeWall, type SetupRecord } from './setup.js';
import { stateOf } from './state.js';
import { MachineStates } from './states.js';
import { MachineStore, shownMade, type MachineRecord } from './store.js';
import { machineParagraph } from './texts.js';
import { MachineTurn, type TurnDeps } from './turn.js';
import type { Machines, MachineTurnOpen } from './types.js';
import { backAt, momentsOf, type WaysBackDeps } from './ways-back.js';
import { tellingWrites } from './writes.js';

export { NO_MACHINES, type Machines, type MachineTurnOpen } from './types.js';

export interface MachinesDeps {
  db: DbClient;
  config: AppConfig;
  clock: Clock;
  logger: Logger;
  /** Tells the open screens of a conversation. */
  publish(event: { threadId: string; type: 'machine.updated'; payload: MachineNews } | { threadId: string; type: 'machine_step.updated'; payload: { step: MachineStep } }): void;
  /** What a copy of a project in a workspace needs. Without it no conversation can have one. */
  project?: Pick<ProjectDeps, 'repo' | 'triedOf'> & { create: CreateProject; changes: ProjectDeps['changes'] & Pick<ChangeService, 'assertMayDelete'> };
  /** Another one than the set-up says, for tests. */
  place?: Place;
  /** On the disk where the machines are. */
  freeBytes?(): Promise<number>;
  lineOptions?: HolderDeps['lineOptions'];
  answerMs?: TurnDeps['answerMs'];
  tools?: TurnDeps['tools'];
}

/** So many of the newest steps are on the page of a workspace. */
const STEPS_SHOWN = 100;
/** A look at what runs now is for a screen that asks again soon. */
const LINES_MS = 2_000;
/** So often the app looks which of the moments to go back to are too old. */
const TIDY_STATES_MS = 60 * 60_000;
/** So many of the newest commands the next AI is told of. */
const COMMANDS_TOLD = 5;

interface Known {
  holder: Holder;
  place: Place;
  /** How the workspaces were before. Null: this place cannot keep that. */
  states: MachineStates | null;
}

const refuse = (message: string, problem?: MachineCode, status = 409): AppError =>
  new AppError({ code: status === 404 ? ERROR_CODES.NOT_FOUND : ERROR_CODES.VALIDATION_ERROR, message, status, problem });
const gone = (): AppError => refuse(GONE_WORDS, undefined, 404);

/** Rejects as soon as nobody waits any more. What was begun goes on until it notices. */
function whileWanted<T>(what: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const giveUp = (): void => reject(signal.reason as Error);
    if (signal.aborted) return giveUp();
    signal.addEventListener('abort', giveUp, { once: true });
    what.then(resolve, reject).finally(() => signal.removeEventListener('abort', giveUp));
  });
}

/** A computer of its own for the agents of each conversation, where the owner has set that up on the Mac. */
export function createMachines(deps: MachinesDeps): Machines {
  const { db, config, clock, logger, publish } = deps;
  const { machinesDir, madeDir, attachmentsDir } = config.paths;
  const store = new MachineStore(db);
  const gateway = new GatewayServer();
  /** What a run holds. The step that tells it to go on with another answer gets the same one. */
  const holds = new Map<string, Hold>();
  let known: Known | null = null;
  let tidiedAt = 0;

  const setup = (): SetupRecord | null => readSetup(db, config);

  /** From the first moment on in which there is a set-up. Whatever was left over is tidied up before anything else. */
  function here(): Known | null {
    const ready = setup();
    if (!ready) return null;
    if (known) return known;
    const place = deps.place ?? placeFor(ready.place, ready.home, config, logger);
    const freeBytes = deps.freeBytes ?? (place.kind === 'pretend' ? async () => Infinity : async () => {
      const { bavail, bsize } = await fs.promises.statfs(machinesDir);
      return bavail * bsize;
    });
    const states = place.states ? new MachineStates({ db, store, place, clock, logger, setup, freeBytes, project: project ?? undefined }) : null;
    const holder = new Holder({
      place, store, clock, logger, setup, freeBytes, states: states ?? undefined,
      mayWake: async () => {
        const before = setup()?.wall ?? null;
        const now = await place.mayStart?.(before);
        if (now?.wall && now.wall !== before) writeWall(db, now.wall);
        return now?.words ?? null;
      },
      lineOptions: deps.lineOptions,
      changed: (threadIds) => {
        for (const threadId of threadIds) tell(threadId);
      },
      wentOff: (machineId) => {
        for (const step of store.leaveSteps(machineId, 'stopped', clock.now())) stepChanged(store.threadOfStep(step.id), step);
      },
    });
    known = { holder, place, states };
    void holder.inRow(() => tidyMachines({ place, store, setup: ready, logger })).catch((error: unknown) => {
      logger.warn('workspaces_not_tidy', { error: String(error) });
    });
    tidyStates(known);
    return known;
  }

  /** After the machines, because a state without one is of no use. */
  function tidyStates({ holder, states }: Known): void {
    if (!states) return;
    tidiedAt = clock.now();
    void holder.inRow(() => states.tidy()).catch((error: unknown) => logger.warn('workspace_states_not_tidy', { error: String(error) }));
  }

  const holder = (): Holder => here()?.holder ?? raise(needsMac());
  const recordOf = (id: string): MachineRecord => store.get(id) ?? raise(gone());

  const stepChanged = (threadId: string | null, step: MachineStep): void => {
    if (threadId) publish({ threadId, type: 'machine_step.updated', payload: { step } });
  };
  /** What the screens of a conversation know of its project. */
  const lastTold = new Map<string, string>();
  const tell = (threadId: string): void => {
    if (db.isClosed) return;
    const news = newsOf(threadId);
    if (news.project) lastTold.set(threadId, JSON.stringify(news.project));
    else lastTold.delete(threadId);
    publish({ threadId, type: 'machine.updated', payload: news });
  };

  /** Null: no conversation can have one. */
  const project: Project | null = deps.project?.create({
    repo: deps.project.repo, changes: deps.project.changes, triedOf: deps.project.triedOf,
    store, config, clock, logger, basesDir: config.paths.basesDir, agents: () => setup()?.agents ?? [], changed: tell,
  }) ?? null;
  const projectIn = (threadId: string): { project?: ProjectHere } => {
    const it = project?.of(threadId);
    return it ? { project: it } : {};
  };
  /** Null: where the workspaces are nobody can go back. */
  const waysBack = (): WaysBackDeps | null => {
    const states = here()?.states;
    return states ? { store, states, project } : null;
  };
  /** Whoever is at work now in a conversation with a project, each until it is done there. */
  const inProject = new Set<{ threadId: string }>();
  /** So long nothing is applied in this conversation. Ends with a call of what it gives, which may come twice. */
  function workIn(threadId: string): () => void {
    if (!project?.of(threadId)) return () => {};
    const one = { threadId };
    inProject.add(one);
    const letGo = deps.project!.changes.hold(threadId);
    return () => {
      inProject.delete(one);
      letGo();
    };
  }
  /** What works in a project that is not there any more ends, and with it what it did there since. */
  async function endWorkIn(threadId: string, name: string): Promise<void> {
    const record = [...inProject].some((one) => one.threadId === threadId) ? store.ofThread(threadId) : null;
    if (record) await known?.holder.stop(record.id, takenOut(name));
  }

  function viewOf(record: MachineRecord & { threadId: string }): MachineView {
    const { id, threadId, title, bytes, madeAt, usedAt } = record;
    const now = known?.holder;
    const using = now?.using();
    // A look by the app is the work of no AI.
    const isWork = using?.machineId === id && using.runId !== LOOKING;
    const state = now?.stateOf(id) ?? 'asleep';
    const isOff = !setup()?.isOn || store.switchOf(threadId)?.isOn !== true;
    return {
      id, threadId, title, bytes, madeAt, usedAt,
      state: state === 'asleep' && isOff ? 'off' : state,
      ...(isWork ? { work: { agent: using.agent, since: using.since, why: using.why } } : {}),
      offersDelete: offersDelete(record, clock.now()),
      ...(record.ref === null ? { isEmpty: true as const } : {}),
    };
  }

  /** Also one that is not made yet, once the conversation has asked for it. */
  const shown = (): MachineView[] => store.list().flatMap((record) => (record.threadId === null ? [] : [viewOf({ ...record, threadId: record.threadId })]));

  function waits(): MachineWait[] {
    const now = known?.holder;
    if (!now) return [];
    const using = now.using();
    const behind = using ? { threadId: using.threadId, title: store.get(using.machineId)?.title ?? '', agent: using.agent } : null;
    return now.waits().map(({ threadId, runId, messageId, agent, since }) => ({ threadId, runId, messageId, agent, since, behind }));
  }

  function newsOf(threadId: string): MachineNews {
    const record = store.ofThread(threadId);
    return {
      machine: record ? viewOf({ ...record, threadId }) : null,
      wait: waits().find((wait) => wait.threadId === threadId) ?? null,
      ...projectIn(threadId),
      ...(record ? momentsIn(record.id) : {}),
    };
  }

  function momentsIn(machineId: string): Pick<MachineNews, 'hasMoments' | 'wentBackAt'> {
    const states = known?.states;
    if (!states) return {};
    const wentBackAt = states.now(machineId)?.wentBackAt ?? null;
    const isInOne = states.list(machineId).some(({ project: mark }) => mark !== null && (mark.inside !== null || mark.leaves.length > 0));
    return { ...(isInOne ? { hasMoments: true } : {}), ...(wentBackAt === null ? {} : { wentBackAt }) };
  }

  function overview(): MachinesOverview {
    const now = setup();
    if (now) here();
    return {
      setup: now ? shownSetup(now) : null,
      ...(isElsewhere(db, config) ? { isElsewhere: true } : {}),
      machines: now ? shown() : [],
      waits: waits(),
      bytes: now ? store.list().reduce((sum, { bytes }) => sum + bytes, 0) : 0,
    };
  }

  /** For the owner, who has it on the screen that it is awake. */
  async function through<T>(id: string, what: (line: MachineLine) => Promise<T>): Promise<T> {
    const isAsleep = (): AppError => refuse('The workspace is asleep. Wake it to see its files.', 'machine_asleep');
    const open = holder().lineOf(recordOf(id).id);
    if (!open) throw isAsleep();
    try {
      return await what(open.line);
    } catch (error) {
      if (error instanceof Refused) throw refuse(error.message, undefined, error.code === 'not_found' ? 404 : 400);
      if (!(error instanceof LineEnded)) throw error;
      // The next question may have switched it off to keep it. Nothing is wrong with it then.
      if (!holder().isCurrent(open.line)) throw isAsleep();
      void known?.holder.stop(id, new MachineEnded('away'));
      throw new MachineEnded('away');
    }
  }

  /** What the owner has sent goes in, and the AI is told what is there. */
  async function furnish(
    { line, folders, found }: Woken, hold: Hold,
    { threadId, runId, told, signal }: { threadId: string; runId: string; told: ToldProject | undefined; signal: AbortSignal },
  ): Promise<{ state: string; notices: string[] }> {
    const { machineId } = hold;
    const put = await putIn({ store, attachmentsDir, madeDir }, { machineId, threadId, line, signal, begins: () => hold.doing('Putting in what you sent') });
    const question = store.questionOf(runId);
    const { madeAt } = recordOf(machineId);
    const wentBack = typeof known?.states?.now(machineId)?.wentBackAt === 'number';
    const state = await stateOf(line, {
      ...(wentBack ? { wentBack } : {}),
      isEmptyAgain: found === 'lost', put, signal,
      sentNow: store.sentIn(threadId).filter(({ messageId }) => messageId === question),
      // Those of an earlier one say nothing about this one.
      steps: store.lastCommands(machineId, madeAt, COMMANDS_TOLD),
      ...(told ? { project: { told, folders } } : {}),
    });
    return { state, notices: put.leftOut.map(({ file, why }) => `“${file.name}” did not go into the workspace. ${why}`) };
  }

  /** The same workspace for what the app does in it itself: from the first thing that it writes there, it is like none of its states. */
  const forApp = (woken: Woken, machineId: string): Woken => ({ ...woken, line: tellingWrites(woken.line, () => store.touched(machineId)) });

  /** Why somebody could not go on in a workspace, for whoever asked. One that does not answer goes off. */
  async function whyNot(error: unknown, { machineId, signal: ended }: Hold, over: AbortSignal): Promise<unknown> {
    if (over.aborted) return over.reason;
    if (!(error instanceof LineEnded)) return error;
    const away = new MachineEnded('away');
    await known?.holder.stop(machineId, away);
    // The holder may know better why it is gone.
    return ended.aborted ? ended.reason : away;
  }

  async function openTurn(o: Parameters<Machines['openTurn']>[0]): Promise<MachineTurnOpen | null> {
    const { threadId, runId, messageId, agent, signal, withoutProject } = o;
    const now = here();
    if (!now) throw new MachineEnded('taken');
    let hold = holds.get(runId);
    if (hold) hold.passTo({ messageId, agent });
    else {
      try {
        hold = await now.holder.take({ threadId, runId, messageId, agent }, signal);
      } catch (error) {
        if (error instanceof WithoutMachine) return null;
        throw error;
      }
      holds.set(runId, hold);
    }
    const { machineId, signal: ended } = hold;
    const over = AbortSignal.any([ended, signal]);
    const woken = await whileWanted(hold.wake(), over);
    // Before anything goes in, and not before the workspace was made: how it was then is what this answer stands on.
    const begunAt = clock.now();
    const app = forApp(woken, machineId);
    const of = { threadId, runId, messageId, agent };
    const letGo = workIn(threadId);
    /** What of the project is in there. Null: none. */
    let inside: Awaited<ReturnType<Project['begin']>> = null;
    let furnished: Awaited<ReturnType<typeof furnish>>;
    const writeDown = (): void => store.answerBegins({ ...of, machineId, before: woken.before, project: inside?.here }, begunAt);
    // This can take a while before there is any step, so the screens are told of it.
    const doing = (words: string): void => {
      hold.doing(words);
      tell(threadId);
    };
    try {
      if (project) {
        // It may have been chosen while this one waited for its turn, or have come back with going back.
        if (!project.mayWorkThere(threadId, agent)) {
          letGo();
          return null;
        }
        let said = false;
        inside = await project.begin({ ...of, machineId, woken: app, withoutProject, signal: over, doing: (words) => (said = true, doing(words)) });
        if (said) doing('');
      }
      if (!inside?.told) letGo();
      furnished = await furnish(app, hold, { threadId, runId, told: inside?.told ?? undefined, signal: over });
    } catch (error) {
      letGo();
      const why = await whyNot(error, hold, over);
      if (inside && inside.here.notes.length > 0) {
        // It went in all the same, and what stayed out is said only once.
        writeDown();
        store.answerEnds(messageId, { by: why instanceof MachineEnded ? why.why : null }, clock.now());
      }
      throw why;
    }
    writeDown();
    const toldProject = inside?.told ? { project: inside.told } : {};
    let hadSteps = false;
    const turn = new MachineTurn(
      {
        store, now: () => clock.now(), answerMs: deps.answerMs, tools: deps.tools,
        stepChanged: (id, step) => {
          hadSteps = true;
          stepChanged(id, step);
        },
        stop: (id, why) => void now.holder.stop(id, why),
        ...toldProject,
      },
      of, hold, woken,
    );
    const way = await gateway.open(turn).catch((error: unknown) => {
      letGo();
      throw error;
    });
    let closing: Promise<ChangeResult | null> | null = null;
    let stopping: Promise<void> | null = null;
    const end = async (isStopped: boolean): Promise<ChangeResult | null> => {
      way.close();
      let found: ChangeResult | null = null;
      try {
        await turn.close(isStopped);
        const canLook = !isStopped && !woken.line.ended;
        const looking = canLook && inside?.told && project ? project.end({ ...of, machineId, woken: app, hadSteps }) : null;
        const more = await (canLook ? fetchMade(
          { store, madeDir, now: () => clock.now(), failed: (error) => logger.warn('workspace_result_not_fetched', { runId, error: String(error) }) },
          { machineId, ...of }, woken.line,
        ) : 0);
        found = await looking;
        await stopping;
        store.answerEnds(messageId, { by: ended.aborted ? (ended.reason as MachineEnded).why : null, more }, clock.now());
      } catch (error) {
        logger.warn('workspace_answer_not_closed', { runId, error: String(error) });
      } finally {
        letGo();
      }
      return found;
    };
    const close: MachineTurnOpen['close'] = async ({ isStopped = false } = {}) => {
      // Also in the middle of a quiet end. Whatever is still being fetched ends with it.
      if (isStopped) stopping ??= endRun(runId, { isStopped });
      closing ??= end(isStopped);
      await Promise.allSettled([closing, stopping]);
      return closing;
    };
    // Whoever begins to listen now would never hear of an end that has been there already.
    if (over.aborted) {
      await close({ isStopped: true });
      throw over.reason as Error;
    }
    const { state, notices } = furnished;
    return {
      gateway: way, paragraph: machineParagraph({ folders: woken.folders, state, ...toldProject }), signal: ended, close,
      notices: [...(inside?.here.notes ?? []), ...notices],
    };
  }

  async function endRun(runId: string, { isStopped = false }: { isStopped?: boolean } = {}): Promise<void> {
    const hold = holds.get(runId);
    if (!hold) return;
    holds.delete(runId);
    await hold.release({ isStopped });
  }

  /** The conversation has none any more. `isOver`: the conversation itself is gone. */
  async function remove(record: MachineRecord): Promise<void> {
    const known = here();
    // Of a set-up that is not here nothing can be deleted. Whoever has it does that.
    if (known) await known.holder.remove(record.id);
    if (record.threadId === null) return;
    // Not before: as long as a copy of the project is in there, the app has to know it.
    if (known) project?.gone(record.threadId);
    tell(record.threadId);
  }

  /** "Look for changes now". The owner waits for it, so it does not stand in the row behind others. */
  async function lookNow(threadId: string): Promise<ProjectFound> {
    assertOnIn(threadId);
    const here = project?.of(threadId);
    // Before anything is switched on for it.
    if (!project || !here || here.state === 'out') return NO_PROJECTS.lookNow(threadId);
    const record = store.ofThread(threadId);
    if (!record?.ref) throw gone();
    const now = holder();
    const using = now.using();
    if (using?.threadId === threadId) throw refuse('The workspace is in use. Try again when it is done.', 'machine_in_use');
    if (using || now.waits().length > 0) throw refuse('Another workspace is in use. One is awake at a time.', 'machine_in_use');
    const agent = store.lastSteps(record.id, 1)[0]?.agent ?? 'claude';
    // Nobody can get in between, because it is free.
    const hold = await now.take({ threadId, runId: LOOKING, messageId: '', agent }, new AbortController().signal);
    const letGo = workIn(threadId);
    try {
      const woken = await whileWanted(hold.wake(), hold.signal);
      return await project.lookNow({ threadId, machineId: hold.machineId, woken: forApp(woken, hold.machineId), signal: hold.signal });
    } catch (error) {
      throw await whyNot(error, hold, hold.signal);
    } finally {
      letGo();
      await hold.release();
    }
  }

  /**
   * How the workspace was before a question, or before the owner went back. Nothing is written to the folder of a project
   * meanwhile, because what is written there counts for the copy that is in the workspace at that moment.
   */
  async function goBack(id: string, to: Parameters<Machines['goBack']>[1]): Promise<{ at: number }> {
    const { threadId } = recordOf(id);
    if (threadId === null) throw gone();
    if (!setup()?.isOn) throw needsMac();
    const now = holder();
    if (!project?.of(threadId)) return now.goBack(id, to);
    const { changes } = deps.project!;
    const letGo = changes.hold(threadId);
    try {
      changes.assertMayDelete(threadId);
      return await now.goBack(id, to);
    } finally {
      letGo();
    }
  }

  function assertOnIn(threadId: string): void {
    if (!setup()?.isOn) throw needsMac();
    if (!store.switchOf(threadId)?.isOn) throw refuse('Switch the workspace on first.');
  }

  /** For the engine and the routes. Whatever takes the project out from under an answer ends that answer. */
  const doors: ProjectDoors = !project ? NO_PROJECTS : {
    async offer(o) {
      if (!setup()?.isOn) throw needsMac();
      return project.offer(o);
    },
    async choose(threadId, choice) {
      assertOnIn(threadId);
      const before = project.of(threadId);
      const isNew = (await project.choose(threadId, choice)) !== false;
      if (before && isNew && project.of(threadId)?.state !== 'in') await endWorkIn(threadId, before.name);
    },
    async change(threadId, o) {
      const before = project.of(threadId);
      await project.change(threadId, o);
      // It goes in again with the next question, and in the place of what is there now.
      if (before?.state === 'in' && project.of(threadId)?.state !== 'in') await endWorkIn(threadId, before.name);
    },
    async takeOut(threadId) {
      const before = project.of(threadId);
      await project.takeOut(threadId);
      if (before) await endWorkIn(threadId, before.name);
    },
    lookNow,
    of: (threadId) => project.of(threadId),
    mayWorkThere: (threadId, agent) => project.mayWorkThere(threadId, agent),
    tellIfNew(threadId) {
      const now = project.of(threadId);
      if (now && JSON.stringify(now) !== lastTold.get(threadId)) tell(threadId);
    },
  };

  return {
    agentsFor(threadId) {
      const now = setup();
      return now?.isOn && store.switchOf(threadId)?.isOn && here() ? now.agents : [];
    },
    told(threadId) {
      const known = here();
      if (!known) return '';
      const ref = store.ofThread(threadId)?.ref;
      // A pretend one has its folder only once it is there. In a real one it is always the same.
      return machineParagraph({ folders: ref || known.place.kind === 'vm' ? known.place.folders(ref ?? '') : { work: '/work' } });
    },
    openTurn,
    endRun,
    sendGiven: (threadId, messageId, ids) => sendGiven(store, threadId, messageId, ids),
    async removeLeft(threadId) {
      project?.gone(threadId);
      await fs.promises.rm(madeDirOf(madeDir, threadId), { recursive: true, force: true });
      // Its row has lost the conversation, so whatever has none is meant.
      for (const record of store.list()) if (record.threadId === null) await remove(record);
    },

    overview,
    newsOf,
    async detail(id) {
      const record = recordOf(id);
      if (record.threadId === null) throw gone();
      const steps = store.lastSteps(id, STEPS_SHOWN);
      const current = steps.find(({ state, tool }) => state === 'running' && tool === 'workspace_run');
      const line = known?.holder.lineOf(id)?.line;
      let lines = '';
      if (current && line) {
        const look = await line.look(current.id, { waitMs: 0, signal: AbortSignal.timeout(LINES_MS) }).catch(() => null);
        if (look) lines = look.isWhole ? look.head : look.tail;
      }
      // The look may have taken a moment.
      const now = recordOf(id);
      if (now.threadId === null) throw gone();
      const ways = waysBack();
      return {
        ...viewOf({ ...now, threadId: now.threadId }), size: now.size, sentBytes: now.sentBytes, lines, steps, ...projectIn(now.threadId),
        ...(ways ? { moments: momentsOf(ways, id) } : {}),
      };
    },
    async stop(id) {
      if (id !== null) recordOf(id);
      await known?.holder.stop(id);
    },
    async fresh(id) {
      const { threadId } = recordOf(id);
      await holder().remove(id, { isFresh: true });
      if (!project || threadId === null) return;
      project.fresh(threadId);
      tell(threadId);
    },
    async remove(id) {
      const record = recordOf(id);
      const { threadId } = record;
      const before = threadId ? store.switchOf(threadId) : null;
      if (threadId && before) store.switchThread(threadId, { ...before, isOn: false });
      holder();
      await remove(record);
    },
    goBack,
    async wake(id) {
      const { threadId } = recordOf(id);
      if (!setup()?.isOn) throw needsMac();
      const now = holder();
      const using = now.using();
      if ((using && using.threadId !== threadId) || (!using && now.waits().length > 0)) {
        throw refuse('Another workspace is in use. One is awake at a time.', 'machine_in_use');
      }
      await now.wakeByOwner(id);
    },
    async lower({ isOn, withoutAgents }) {
      if (!setup()) throw needsMac();
      lowerSetup(db, { isOn, withoutAgents });
      const now = known?.holder;
      const taken = new MachineEnded('taken');
      const isMeant = (agent: ProviderId): boolean => isOn === false || withoutAgents?.includes(agent) === true;
      now?.endWaits(({ agent }) => isMeant(agent), taken);
      const using = now?.using();
      if (now && using && isMeant(using.agent)) await now.stop(using.machineId, taken);
      else if (now && isOn === false) await now.stop(null, taken);
      for (const { threadId } of shown()) tell(threadId);
      return overview();
    },
    async check() {
      const at = holder();
      if (at.using()) throw refuse('The workspace is in use. Try again when it is done.', 'machine_in_use');
      const nothing: WallCheck = { at: clock.now(), checkedFor: '', lines: WALL_WAYS.map((to) => ({ to, found: 'not_tried' })) };
      try {
        writeWall(db, await at.alone(async () => (await here()!.place.checkWall?.(setup()?.wall)) ?? nothing));
      } catch (error) {
        if (!(error instanceof PlaceTrouble)) throw error;
        logger.warn('workspace_not_checked', { why: error.why, cause: String(error.cause) });
        writeWall(db, { ...nothing, yesTo: setup()?.wall?.yesTo });
        throw refuse(error.message);
      }
      return overview();
    },
    switchOn(threadId, { knowsYou }) {
      if (!setup()?.isOn) throw needsMac();
      const before = store.switchOf(threadId);
      if (before?.isOn !== true) assertNothingElseUsed(db, threadId);
      const machine = { isOn: true, knowsYou: knowsYou ?? before?.knowsYou ?? false };
      store.switchThread(threadId, machine);
      tell(threadId);
      return machine;
    },
    async switchOff(threadId) {
      const before = store.switchOf(threadId);
      if (!before) return null;
      const machine = { ...before, isOn: false };
      store.switchThread(threadId, machine);
      const record = store.ofThread(threadId);
      if (record) await known?.holder.stop(record.id, new MachineEnded('taken'));
      tell(threadId);
      return machine;
    },
    answerWithout: (runId) => known?.holder.goOnWithout(runId) ?? false,
    look: (id, at, from) =>
      through(id, async (line) => {
        try {
          return { kind: 'folder', ...(await line.list(at, from)) };
        } catch (error) {
          // A file is no folder that could be found. What is not there either way says so by itself.
          if (!(error instanceof Refused) || error.code !== 'not_found') throw error;
          return { kind: 'text', ...(await line.read(at, { from: Math.max(1, from) })) };
        }
      }),
    download: (id, at) =>
      through(id, async (line) => {
        const pieces = line.pieces(at, { mostBytes: Number.MAX_SAFE_INTEGER });
        const first = await pieces.next();
        return {
          name: path.posix.basename(at),
          pieces: (async function* () {
            const isSaved = holder().beginSave();
            try {
              if (first.value) yield first.value;
              for await (const piece of pieces) {
                // So that it does not fall asleep in the middle of a large one.
                known?.holder.lineOf(id);
                yield piece;
              }
            } finally {
              isSaved();
            }
          })(),
        };
      }),
    async give(threadId, name, pieces) {
      if (!store.switchOf(threadId)?.isOn) throw refuse('Switch the workspace on first. Then it can take any file.');
      return keepGiven({ store, madeDir, secretGuardMode: config.secretGuardMode, now: () => clock.now() }, threadId, name, pieces);
    },
    giveAgain: (threadId, messageId) => giveAgain({ store, madeDir, now: () => clock.now() }, threadId, messageId),
    takeBack: (threadId, id) => dropGiven({ store, madeDir }, { threadId, id }),
    givenIn: (threadId) => store.givenIn(threadId),
    answerOf(messageId) {
      const answer = store.answer(messageId);
      if (!answer) return null;
      const { sentBytes, endedBy, moreMade, project: went } = answer;
      const ways = waysBack();
      return {
        steps: store.stepsOf(messageId), made: store.madeIn(messageId).map(shownMade), sentBytes,
        ...(endedBy ? { endedBy } : {}), ...(moreMade > 0 ? { moreMade } : {}), ...(went ? { project: went } : {}),
        ...(ways ? backAt(ways, messageId) : {}),
      };
    },
    countMade: (runId) => store.countMade(runId),
    made(id) {
      const file = store.oneMade(id);
      return file && { file: shownMade(file), path: file.stored === null ? null : path.join(madeDirOf(madeDir, file.threadId), file.stored) };
    },
    project: doors,

    recover() {
      // Nobody saw the end of what was running when the app went away.
      store.leaveSteps(null, 'unknown', clock.now());
      // Like machines that nobody remembers: after a restore they can still be wanted.
      if (setup()?.isOn) tidyMade(db, madeDir);
      project?.tidy();
      here();
    },
    tidy() {
      store.forgetOldSteps(clock.now());
      if (setup()?.isOn) void here()?.place.lookAtVersion?.().catch((error: unknown) => logger.warn('workspace_version_not_looked_at', { error: String(error) }));
      if (known && clock.now() - tidiedAt >= TIDY_STATES_MS) tidyStates(known);
      void dropOldGiven({ store, madeDir }, clock.now()).catch((error: unknown) => logger.warn('workspace_files_not_tidy', { error: String(error) }));
    },
    async end() {
      holds.clear();
      await known?.holder.end();
      await gateway.stop();
    },
    async settled() {
      await known?.holder.settled();
    },
  };
}

function raise(error: Error): never {
  throw error;
}
