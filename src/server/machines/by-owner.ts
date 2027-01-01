import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isClosedOff, needsYes, WALL_WAYS, type MachineSize, type WallCheck } from '../../shared/machines.js';
import type { ProviderId } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { madeDirOf } from './keeper.js';
import { PlaceTrouble, type MakeStep } from './places/types.js';
import type { VmPlace } from './places/vm.js';
import { forgetSetup, isElsewhere, isShared, lowerSetup, readSetup, writeSetup, writeWall, type SetupRecord } from './setup.js';
import { StateRows } from './states.js';
import { MachineStore, type MachineRecord } from './store.js';
import { isOurs, isSetUp } from './vm-folder.js';

/**
 * What the owner does with workspaces on the Mac itself, on the page and in the Terminal. This runs in a process of its own
 * while the app may be at work: the app reads what is set up from the database each time, and lets go within a second of what
 * was taken away.
 */

/** Of one that is made, or was and can come back. `isOn` is null while the program that would know it is not there. */
export interface OwnMachine extends MachineRecord {
  threadId: string;
  isOn: boolean | null;
  /** The name of the project whose copy is in it. */
  project: string | null;
  /** The owner can go back to how it was before a question. That goes with it. */
  hasMoments: boolean;
}

export type MakingStep = MakeStep | { at: 'wall' };

/** So long the app gets to switch one off itself, because it lets everything be written down before. */
const APP_MS = 3_000;
const LOOK_MS = 250;

/** With a yes for what the owner may pass over. */
const withYes = (wall: WallCheck): WallCheck => ({
  ...wall,
  yesTo: [...new Set([...(wall.yesTo ?? []), ...needsYes(wall).flatMap(({ sign }) => sign ?? [])])],
});
/** Only a yes of the owner is missing. */
export const canGoOn = (wall: WallCheck | null): boolean => wall !== null && !isClosedOff(wall) && isClosedOff(withYes(wall));

/** For a form, so that it does not undo what was changed after it was shown. */
export const whoMay = ({ agents }: Pick<SetupRecord, 'agents'>): string => agents.join();

export class OwnMachines {
  readonly store: MachineStore;

  constructor(
    private readonly db: DbClient,
    private readonly config: AppConfig,
    readonly place: VmPlace,
  ) {
    this.store = new MachineStore(db);
  }

  setup = (): SetupRecord | null => readSetup(this.db, this.config);
  isElsewhere = (): boolean => isElsewhere(this.db, this.config);

  /** By this set-up, by one from before or by another AI-Collab. A stop then takes nothing away. */
  isPrepared = (): boolean => this.place.prepared() !== null || isSetUp(this.place.folder);

  // Setting up

  /**
   * Loads what is missing, tries it, and looks whether it is closed off. Only then the AIs in `next` may use workspaces.
   * Null: who may, and how big they are, stays as it is. After a stop nothing is left of what was not there before. Gives why
   * nobody could look at the wall, or null.
   */
  async make(next: { agents: readonly ProviderId[]; size: MachineSize } | null, say: (step: MakingStep) => void, signal: AbortSignal): Promise<string | null> {
    const { place, db, config } = this;
    const wasThere = this.isPrepared();
    await place.assertMayLoad();
    signal.throwIfAborted();
    try {
      await place.prepare(say, signal);
      say({ at: 'wall' });
      const found = await this.lookAtWall(signal);
      signal.throwIfAborted();
      if (next) writeSetup(db, config, { place: 'vm', ...next, wall: found.wall }, Date.now());
      await this.keepWall(found);
      return found.trouble?.message ?? null;
    } catch (error) {
      if (signal.aborted && !wasThere) await place.removeAll();
      throw error;
    }
  }

  /** Also when nobody could look: what was known before does not count any more then. */
  private async lookAtWall(signal?: AbortSignal): Promise<{ wall: WallCheck; trouble?: PlaceTrouble }> {
    const before = this.setup()?.wall ?? null;
    try {
      return { wall: await this.place.checkWall(before, signal) };
    } catch (trouble) {
      signal?.throwIfAborted();
      if (!(trouble instanceof PlaceTrouble)) throw trouble;
      const nothing: WallCheck = { at: Date.now(), checkedFor: '', lines: WALL_WAYS.map((to) => ({ to, found: 'not_tried' })) };
      return { wall: { ...nothing, ...(before?.yesTo ? { yesTo: before.yesTo } : {}) }, trouble };
    }
  }

  /** Tries the wall and keeps what came out. */
  async check(signal?: AbortSignal): Promise<WallCheck> {
    const found = await this.lookAtWall(signal);
    await this.keepWall(found);
    if (found.trouble) throw found.trouble;
    return found.wall;
  }

  /** What is on has the same hole as the one that was tried, so it goes off. */
  private async keepWall({ wall, trouble }: { wall: WallCheck; trouble?: PlaceTrouble }): Promise<void> {
    writeWall(this.db, wall);
    try {
      await this.offWhereOpen();
    } catch (error) {
      // The program that does not try it may not switch anything off either. The first of the two is told.
      if (!trouble) throw error;
    }
  }

  private async offWhereOpen(): Promise<void> {
    const setup = this.setup();
    if (setup && !isClosedOff(setup.wall) && this.place.isReady()) await this.end((ref) => ref.includes(setup.tag), 0);
  }

  /** The owner goes on with this VPN, or with this router. It counts for that one from now on. */
  goOn(): void {
    const wall = this.setup()?.wall ?? null;
    if (wall && canGoOn(wall)) writeWall(this.db, withYes(wall));
  }

  /** The owner does not want that any more. What is on goes off, because it is in that network. */
  async takeYesBack(): Promise<void> {
    const setup = this.setup();
    if (!setup?.wall) return;
    writeWall(this.db, { ...setup.wall, yesTo: [] });
    await this.offWhereOpen();
  }

  /**
   * More, or something else, than was set up. `basedOn`: `whoMay` when the owner began to choose. False: somebody has changed
   * that since, on the phone or in another window.
   */
  change(o: { agents?: readonly ProviderId[]; size?: MachineSize; isOn?: true }, basedOn?: string): boolean {
    const now = this.setup();
    if (!now || (basedOn !== undefined && basedOn !== whoMay(now))) return false;
    writeSetup(this.db, this.config, { place: now.place, agents: now.agents, size: now.size, wall: now.wall, isOn: now.isOn, ...o }, Date.now());
    return true;
  }

  // The workspaces of the conversations

  /** The last used first. One that is not made yet takes nothing and is not here, unless it only went back to how it was before that. */
  async list(): Promise<OwnMachine[]> {
    const there = this.setup() ? this.store.list() : [];
    const isOn = new Map(this.place.isReady() ? (await this.place.list()).map((one) => [one.ref, one.isOn]) : []);
    const withMoments = new Set(new StateRows(this.db).list().map(({ machineId }) => machineId));
    return there.flatMap((one) =>
      one.threadId === null || (one.ref === null && !withMoments.has(one.id)) ? [] : [{
        ...one, threadId: one.threadId, isOn: this.place.isReady() ? (one.ref !== null && isOn.get(one.ref) === true) : null,
        project: one.ref === null ? null : this.projectIn(one.threadId, one.madeAt), hasMoments: withMoments.has(one.id),
      }]);
  }

  private projectIn(threadId: string, madeAt: number): string | null {
    return this.db.get<{ name: string }>(
      `SELECT folder_name AS name FROM machine_projects WHERE thread_id = ? AND made_at = ? AND state = 'in'`, threadId, madeAt,
    )?.name ?? null;
  }

  /** Nobody may use one any more, and what is on goes off. */
  async off(): Promise<void> {
    const setup = this.setup();
    if (!setup) return;
    lowerSetup(this.db, { isOn: false });
    if (this.place.isReady()) await this.end((ref) => ref.includes(setup.tag));
  }

  /** Only the one of this conversation, which goes on without it. The files in it stay. */
  async offIn({ threadId, ref }: Pick<OwnMachine, 'threadId' | 'ref'>): Promise<void> {
    const before = this.store.switchOf(threadId);
    if (before) this.store.switchThread(threadId, { ...before, isOn: false });
    if (ref !== null && this.place.isReady()) await this.end((one) => one === ref);
  }

  /**
   * With everything in it, and with every moment to go back to. The rows go first: when the app is just going back with it, it
   * finds that out and leaves nothing behind either.
   */
  async remove(machine: Pick<OwnMachine, 'id' | 'threadId' | 'ref'>): Promise<void> {
    await this.offIn(machine);
    // Where the program does not answer, nothing is forgotten either.
    await this.place.list();
    this.store.forget(machine.id);
    this.forgetProjects([machine.threadId]);
    await this.deleteAll((name) => name.includes(machine.id));
  }

  /** Whatever the program knows by such a name. One that does not go does not hold up the others. */
  private async deleteAll(isMeant: (name: string) => boolean): Promise<void> {
    const { place } = this;
    const failed: unknown[] = [];
    const all = [
      ...((await place.states?.list()) ?? []).filter(isMeant).map((state) => () => place.states!.drop(state)),
      ...(await place.list()).filter(({ ref }) => isMeant(ref)).map(({ ref }) => () => place.remove(ref)),
    ];
    for (const remove of all) await remove().catch((error: unknown) => failed.push(error));
    if (failed.length > 0) throw failed[0];
  }

  /** The permission for a project, and what the app keeps to compare its copy. The folder of the owner stays as it is. */
  private forgetProjects(threadIds: readonly string[]): void {
    for (const threadId of threadIds) {
      this.db.run('DELETE FROM machine_projects WHERE thread_id = ?', threadId);
      fs.rmSync(madeDirOf(this.config.paths.basesDir, threadId), { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private async end(isMeant: (ref: string) => boolean, appMs = APP_MS): Promise<void> {
    const areOn = async (): Promise<string[]> => (await this.place.list()).filter(({ ref, isOn }) => isOn && isMeant(ref)).map(({ ref }) => ref);
    for (const until = Date.now() + appMs; Date.now() < until && (await areOn()).length > 0; ) await sleep(LOOK_MS);
    for (const ref of await areOn()) await this.place.off(ref);
  }

  // The end of everything

  /** Another AI-Collab on this Mac uses the same folder, so the program and what belongs to that one stay. */
  isShared = (): boolean => isShared(this.config);

  /** Something is in the folder, and nobody has set anything up: from a try that failed, or from before an older backup. */
  hasLeftover = (): boolean => this.setup() === null && isOurs(this.place.folder) && !this.isShared();

  /** All workspaces with everything in them, the program and Linux. Afterwards nothing is set up here. */
  async removeAll(): Promise<void> {
    const { place, db } = this;
    const setup = this.setup();
    if (!setup && !this.hasLeftover()) return;
    if (setup && this.isShared()) {
      await this.off();
      await this.deleteAll((name) => name.includes(setup.tag));
    } else {
      // The program may be broken. The place then ends them without it.
      if (setup) await this.off().catch(() => undefined);
      await place.removeAll();
    }
    this.forgetProjects(db.all<{ id: string }>('SELECT thread_id AS id FROM machine_projects').map(({ id }) => id));
    if (setup) forgetSetup(db, setup);
  }
}
