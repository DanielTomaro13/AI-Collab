import type { Context, Hono } from 'hono';
import os from 'node:os';
import { isClosedOff, type MachineSize } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import { appNow } from '../connections/mac-page-questions.js';
import { orStopped, PageError, STOPPED, typedIn, wordsOf, type Desk } from '../connections/mac-page-desk.js';
import type { Job, Outcome } from '../connections/mac-page-jobs.js';
import type { Note, Typed } from '../connections/mac-page-views.js';
import { createLogger } from '../logger.js';
import { aisHere, updateWords, type AiHere } from './ais-here.js';
import { canGoOn, OwnMachines, whoMay, type OwnMachine } from './by-owner.js';
import { offersDelete } from './keeper.js';
import {
  chooseWhoSheet,
  deleteAllSheet,
  liveSheet,
  machineSheet,
  madeUpSheet,
  OLD_APP,
  readySheet,
  sizeSheet,
  sizesFor,
  startWorkspacesSheet,
  wallSheet,
  whoSheet,
  workspacesSheet,
  type AiRow,
  type Live,
  type SecondLock,
  type Stand,
} from './mac-page-workspace-views.js';
import { vmPlaceOf } from './places/index.js';
import { PlaceTrouble } from './places/types.js';
import type { VmPlace } from './places/vm.js';
import { loadBytes, systemOf, thisComputer, usualSize, whyNotHere } from './prepare.js';
import type { SetupRecord } from './setup.js';
import { bytesOnDisk } from './vm-folder.js';

export interface WorkspacePageOptions {
  /** Only tests set these. */
  place?: VmPlace;
  look?: () => Promise<AiHere[]>;
  isAppRunning?: () => Promise<boolean>;
  isBuilt?: () => boolean;
  macMemoryMb?: number;
}

/** So long the page believes what the programs of the AIs have said about themselves. */
const LOOKED_MS = 5 * 60_000;
const HOME = '/workspaces';
/** An empty folder is not. */
const WORTH_DELETING = 1_000_000;
const GONE = 'This workspace is not there any more.';
const NO_PROGRAM = 'The program that runs them is missing. Get it first.';

/** Everything on the page on the Mac that has to do with workspaces. One thing at a time is under way here. */
class WorkspaceDesk {
  readonly own: OwnMachines;
  private looked: { ais: AiHere[]; isAllowed: boolean; at: number } | null = null;
  private current: { job: Promise<Job>; live: Live } | null = null;

  constructor(
    readonly desk: Desk,
    readonly o: WorkspacePageOptions,
  ) {
    const { config, db } = desk;
    const logger = createLogger('warn', undefined, { stdoutWriter: (line) => process.stderr.write(line) });
    this.own = new OwnMachines(db, config, o.place ?? vmPlaceOf(config.paths.machinesDir, config, logger));
  }

  // --- What is known ---

  get known(): { ais: AiHere[]; isAllowed: boolean } | null {
    return this.looked && Date.now() - this.looked.at < LOOKED_MS ? this.looked : null;
  }

  forget(): void {
    this.looked = null;
  }

  async look(): Promise<void> {
    const [ais, { isAllowed }] = await Promise.all([(this.o.look ?? (() => aisHere(this.desk.config)))(), this.own.place.lookAtVersion()]);
    this.looked = { ais, isAllowed, at: Date.now() };
  }

  ids(can: AiHere['can']): ProviderId[] {
    return (this.known?.ais ?? []).flatMap((ai) => (ai.can === can ? [ai.id] : []));
  }

  /** Everybody who could be chosen, and those who are. */
  rows(chosen: readonly ProviderId[]): AiRow[] {
    const here = this.known?.ais ?? [];
    const away = chosen.filter((id) => !here.some((ai) => ai.id === id));
    return [
      ...here.map(({ id, can }): AiRow => ({ id, isTicked: chosen.includes(id), ...(can === 'too_old' ? { problem: updateWords([id])! } : {}) })),
      ...away.map((id): AiRow => ({ id, isTicked: true, problem: 'It is not set up on this Mac now.' })),
    ];
  }

  async missing(): Promise<{ words: string; canChange: boolean } | null> {
    const check = await this.own.place.check();
    return check.isPossible ? null : { words: whyNotHere(check), canChange: check.why !== 'chip' };
  }

  secondLock = (): SecondLock | undefined => this.own.place.prepared()?.secondLock;

  setup(): SetupRecord {
    const setup = this.own.setup();
    if (!setup) throw new PageError('Workspaces are not set up yet.');
    return setup;
  }

  standOf(setup: SetupRecord, missing: unknown): Stand {
    if (missing) return 'not_possible';
    if (!setup.isOn) return 'off';
    if (!this.own.place.isReady()) return 'load';
    if (this.known?.isAllowed === false) return 'old_app';
    return isClosedOff(setup.wall) ? 'on' : 'closed';
  }

  isReadyToUse(setup: SetupRecord): boolean {
    return setup.isOn && setup.agents.length > 0 && this.own.place.isReady() && isClosedOff(setup.wall);
  }

  async machine(id: string): Promise<OwnMachine> {
    const one = (await this.own.list()).find((machine) => machine.id === id);
    if (!one) throw new PageError(GONE);
    return one;
  }

  // --- What the owner has typed ---

  whoIn(typed: Typed, chosen: readonly ProviderId[] = []): ProviderId[] {
    const may = [...new Set([...this.ids('yes'), ...chosen])];
    return may.filter((id) => typed[`agent.${id}`] === 'yes');
  }

  get macMemoryMb(): number {
    return this.o.macMemoryMb ?? os.totalmem() / 1024 ** 2;
  }

  sizeIn(typed: Typed, now: MachineSize): MachineSize {
    const { disk, memory } = sizesFor(now, this.macMemoryMb);
    const diskGb = Number(typed.disk);
    const memoryMb = Number(typed.memory);
    if (!disk.includes(diskGb) || !memory.includes(memoryMb)) throw new PageError('Choose one of the sizes.');
    return { ...now, diskGb, memoryMb };
  }

  // --- What takes a while ---

  /** Pressing twice, or in two windows, leads to what is already under way. */
  async run(c: Context, live: Live, work: (signal: AbortSignal, live: Live) => Promise<Outcome>): Promise<Response> {
    this.current ??= this.begin(live, work);
    return this.goTo(c, this.current);
  }

  /** The work that is under way, if there is any. */
  waiting(c: Context): Promise<Response> | null {
    return this.current && this.goTo(c, this.current);
  }

  private async goTo(c: Context, { job }: { job: Promise<Job> }): Promise<Response> {
    const { id, outcome } = await job;
    return this.desk.go(c, outcome && 'to' in outcome ? outcome.to : `${HOME}/wait/${id}`);
  }

  private begin(live: Live, work: (signal: AbortSignal, live: Live) => Promise<Outcome>): { job: Promise<Job>; live: Live } {
    const run = async (signal: AbortSignal): Promise<Outcome> => {
      try {
        return await work(signal, live);
      } catch (error) {
        const isOld = error instanceof PlaceTrouble && error.why === 'old_program';
        return this.back({ words: signal.aborted ? STOPPED : isOld ? OLD_APP : wordsOf(error) });
      } finally {
        this.current = null;
      }
    };
    return { live, job: this.desk.jobs.start(live.title, live.hint, run, { tidiesUp: true }) };
  }

  async liveOf(job: Job): Promise<Live> {
    const { current } = this;
    return current && (await current.job).id === job.id ? current.live : { title: job.title, hint: job.hint };
  }

  /** What was begun is still taken away then, and that can last some seconds. */
  async stop(id: string): Promise<void> {
    this.desk.jobs.get(id)?.stop();
    const { current } = this;
    if (current && (await current.job).id === id) current.live = { title: 'Stopping', hint: 'What was begun is taken away. This takes a moment.' };
  }

  back(note: Note, to = HOME): Outcome {
    return { to: this.desk.pathWith(to, note) };
  }

  // --- Setting up ---

  /** `next`: missing when only the program is brought up to date. */
  make(c: Context, next: { agents: ProviderId[]; size: MachineSize } | null): Promise<Response> {
    const live: Live = {
      title: next ? 'Making your workspace' : 'Preparing it again',
      hint: 'How long it takes depends on your internet. Leave this page open.',
      step: { at: 'program' },
      stop: !next ? 'Your workspaces stay as they are.' : this.own.isPrepared() ? 'What was here before stays.' : 'Stop also removes what was loaded.',
    };
    return this.run(c, live, async (signal) => {
      const trouble = await this.own.make(next, (step) => (live.step = step), signal);
      if (trouble) return this.back({ words: trouble }, `${HOME}/wall`);
      if (!isClosedOff(this.setup().wall)) return { to: `${HOME}/wall` };
      return next ? { to: `${HOME}/ready` } : this.back({ words: 'Everything is here, and it is closed off.', kind: 'good' });
    });
  }
}

const CHANGED: Note = { words: 'Somebody has changed this meanwhile, so nothing was saved. Look at it once more.' };

export function workspaceRoutes(app: Hono, desk: Desk, o: WorkspacePageOptions): void {
  const { base, config } = desk;
  const ws = new WorkspaceDesk(desk, o);
  const { own } = ws;

  if (config.pretendMachines) {
    app.get(HOME, (c) => desk.show(c, madeUpSheet(base)));
    app.all(`${HOME}/*`, (c) => desk.go(c, HOME));
    return;
  }

  /** Asks the programs of the AIs first, which takes a second or two. */
  const looksFirst = async (c: Context, to: string): Promise<Response | null> => {
    if (ws.known) return null;
    const note = desk.noteOf(c);
    return desk.work(c, 'Looking at this Mac', 'It asks which of your AIs are set up here.', async (signal) => {
      await orStopped(ws.look(), signal);
      return note ? ws.back(note, to) : { to };
    });
  };

  app.get(HOME, async (c) => {
    const busy = ws.waiting(c) ?? (await looksFirst(c, HOME));
    if (busy) return busy;
    const missing = await ws.missing();
    const note = desk.noteOf(c);
    const setup = own.setup();
    if (!setup) {
      const system = systemOf(await thisComputer());
      const leftover = own.hasLeftover() ? await bytesOnDisk(own.place.folder.dir) : 0;
      return desk.show(c, startWorkspacesSheet(base, {
        able: ws.ids('yes'),
        update: updateWords(ws.ids('too_old')),
        missing,
        size: usualSize(),
        loadsBytes: loadBytes(system ?? 'darwin-arm64'),
        isElsewhere: own.isElsewhere(),
        leftover: leftover > WORTH_DELETING ? leftover : null,
        note,
      }));
    }
    const { agents, isOn, size, wall } = setup;
    return desk.show(c, workspacesSheet(base, {
      stand: ws.standOf(setup, missing),
      isOn,
      missing: missing?.words ?? null,
      agents,
      update: updateWords(ws.ids('too_old').filter((id) => agents.includes(id))),
      size,
      wall,
      machines: (await own.list()).map((one) => ({ ...one, offersDelete: offersDelete(one, Date.now()) })),
      bytes: await bytesOnDisk(own.place.folder.dir),
      note,
    }));
  });

  app.post(`${HOME}/look`, (c) => {
    ws.forget();
    return desk.go(c, HOME);
  });

  // --- Making it ---

  app.get(`${HOME}/choose`, async (c) => {
    const first = await looksFirst(c, `${HOME}/choose`);
    if (first) return first;
    if (own.setup()) return desk.go(c, HOME);
    return desk.show(c, chooseWhoSheet(base, { rows: ws.rows([]), size: usualSize(), macMemoryMb: ws.macMemoryMb, note: desk.noteOf(c) }));
  });

  app.post(`${HOME}/make`, async (c) => {
    const busy = ws.waiting(c);
    if (busy) return busy;
    if (own.setup()) return desk.go(c, HOME, { words: 'Workspaces are set up already.', kind: 'info' });
    if (!ws.known) await ws.look();
    const typed = await typedIn(c);
    const agents = ws.whoIn(typed);
    const isChosen = typed.chosen === 'yes';
    if (agents.length === 0) return desk.go(c, isChosen ? `${HOME}/choose` : HOME, { words: 'Choose at least one AI.' });
    const missing = await ws.missing();
    if (missing) return desk.go(c, HOME);
    return ws.make(c, { agents, size: isChosen ? ws.sizeIn(typed, usualSize()) : usualSize() });
  });

  app.post(`${HOME}/update`, (c) => {
    ws.setup();
    return ws.make(c, null);
  });

  app.get(`${HOME}/wait/:job`, async (c) => {
    const job = desk.jobs.get(c.req.param('job'));
    if (!job) return desk.go(c, HOME);
    const live = await ws.liveOf(job);
    if (!job.outcome) return desk.show(c, liveSheet(base, job.id, live));
    return 'to' in job.outcome ? desk.go(c, job.outcome.to) : desk.show(c, job.outcome.show);
  });
  app.post(`${HOME}/wait/:job/stop`, async (c) => {
    await ws.stop(c.req.param('job'));
    return desk.go(c, `${HOME}/wait/${c.req.param('job')}`);
  });

  app.get(`${HOME}/ready`, async (c) => {
    const setup = ws.setup();
    if (!ws.isReadyToUse(setup)) return desk.go(c, HOME);
    return desk.show(c, readySheet(base, { agents: setup.agents, wall: setup.wall!, secondLock: ws.secondLock(), app: await appNow(config, o) }));
  });

  // --- Whether it is closed off ---

  app.get(`${HOME}/wall`, (c) => {
    const { wall } = ws.setup();
    return desk.show(c, wallSheet(base, { wall, secondLock: ws.secondLock(), canGoOn: canGoOn(wall), note: desk.noteOf(c) }));
  });

  app.post(`${HOME}/check`, (c) => {
    ws.setup();
    if (!own.place.isReady()) throw new PageError(NO_PROGRAM);
    return ws.run(c, {
      title: 'Checking that it is closed off',
      hint: 'It tries every way out from inside a new workspace, which is deleted again. This takes about a minute.',
      stop: 'Then nothing changes.',
    }, async (signal) => {
      try {
        await own.check(signal);
        return { to: `${HOME}/wall` };
      } catch (error) {
        if (signal.aborted) throw error;
        return ws.back({ words: wordsOf(error) }, `${HOME}/wall`);
      }
    });
  });

  app.post(`${HOME}/wall/yes`, (c) => {
    ws.setup();
    own.goOn();
    return desk.go(c, isClosedOff(ws.setup().wall) ? `${HOME}/ready` : `${HOME}/wall`);
  });
  app.post(`${HOME}/wall/no`, (c) =>
    ws.run(c, { title: 'Closing it', hint: 'A workspace that is on is switched off.' }, async () => {
      await own.takeYesBack();
      return { to: `${HOME}/wall` };
    }));

  // --- Who, how big, on and off ---

  app.get(`${HOME}/who`, async (c) => {
    const setup = ws.setup();
    return (await looksFirst(c, `${HOME}/who`))
      ?? desk.show(c, whoSheet(base, { rows: ws.rows(setup.agents), basedOn: whoMay(setup), note: desk.noteOf(c) }));
  });
  app.post(`${HOME}/who`, async (c) => {
    const { agents } = ws.setup();
    if (!ws.known) await ws.look();
    const typed = await typedIn(c);
    if (!own.change({ agents: ws.whoIn(typed, agents) }, typed.basedOn ?? '')) return desk.go(c, `${HOME}/who`, CHANGED);
    return desk.go(c, HOME, { words: 'Saved.', kind: 'good' });
  });

  app.get(`${HOME}/size`, (c) =>
    desk.show(c, sizeSheet(base, { size: ws.setup().size, macMemoryMb: ws.macMemoryMb, note: desk.noteOf(c) })));
  app.post(`${HOME}/size`, async (c) => {
    own.change({ size: ws.sizeIn(await typedIn(c), ws.setup().size) });
    return desk.go(c, HOME, { words: 'Saved.', kind: 'good' });
  });

  app.post(`${HOME}/on`, (c) => {
    ws.setup();
    own.change({ isOn: true });
    return desk.go(c, HOME);
  });
  app.post(`${HOME}/off`, (c) => {
    ws.setup();
    return ws.run(c, { title: 'Switching all off', hint: 'What is in them stays.' }, async () => {
      await own.off();
      return ws.back({ words: 'All workspaces are off, and no AI can use one.', kind: 'good' });
    });
  });

  // --- One of them, and the end of all ---

  app.get(`${HOME}/w/:id`, async (c) => {
    const one = await ws.machine(c.req.param('id'));
    const isUsedThere = ws.setup().isOn && own.store.switchOf(one.threadId)?.isOn === true;
    return desk.show(c, machineSheet(base, { ...one, isUsedThere, offersDelete: false }, desk.noteOf(c)));
  });
  app.post(`${HOME}/w/:id/off`, async (c) => {
    const one = await ws.machine(c.req.param('id'));
    return ws.run(c, { title: 'Switching it off', hint: 'What is in it stays.' }, async () => {
      await own.offIn(one);
      return ws.back({ words: 'It is off. You can switch it on again in the conversation.', kind: 'good' }, `${HOME}/w/${one.id}`);
    });
  });
  app.post(`${HOME}/w/:id/delete`, async (c) => {
    const one = await ws.machine(c.req.param('id'));
    if (!own.place.isReady()) throw new PageError(NO_PROGRAM);
    return ws.run(c, { title: 'Deleting it', hint: 'This takes a moment.' }, async () => {
      await own.remove(one);
      return ws.back({ words: 'The workspace was deleted.', kind: 'good' });
    });
  });

  app.get(`${HOME}/delete`, async (c) => {
    const isLeftover = own.hasLeftover();
    if (!isLeftover) ws.setup();
    return desk.show(c, deleteAllSheet(base, {
      count: isLeftover ? null : (await own.list()).length, bytes: await bytesOnDisk(own.place.folder.dir), isShared: own.isShared(),
    }));
  });
  app.post(`${HOME}/delete`, (c) =>
    ws.run(c, { title: 'Deleting everything', hint: 'This takes a moment.' }, async () => {
      const isShared = own.isShared();
      await own.removeAll();
      return ws.back({ words: isShared ? 'Your workspaces were deleted.' : 'Everything was deleted.', kind: 'good' });
    }));
}
