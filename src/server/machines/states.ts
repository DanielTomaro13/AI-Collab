import { randomBytes } from 'node:crypto';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import { MACHINE_LIMITS, type GoBack, type MachineCode, type MachineSize } from '../../shared/machines.js';
import type { Clock } from '../clock.js';
import type { DbClient } from '../db/client.js';
import type { Logger } from '../logger.js';
import { PlaceTrouble, type Place, type PlaceStates } from './places/types.js';
import type { Project, ProjectMark } from './project/types.js';
import type { SetupRecord } from './setup.js';
import type { MachineStore } from './store.js';

/**
 * How a workspace was before a question, so that it can be like that again. What was in it lies with the program that runs the
 * workspaces, and what the app knew about it stands in the database. A row always goes first: what is left over without one is
 * deleted at the next start, while a row without anything behind it would promise something that is not there.
 */

/** As it is when it is new. That needs no room, and going back there only deletes. */
export const EMPTY = 'empty';
/** Why nobody can say how it was. It stands where otherwise the state stands. */
export type NotKept = 'no_room' | 'too_large' | 'failed';
type NoRoom = 'mac_full' | 'all_full' | 'workspace_full';

export interface StateRecord {
  id: string;
  machineId: string;
  savedAt: number;
  /** When it was last needed: saved, or stood on by an answer, or left by going back. */
  usedAt: number;
  bytes: number;
  /** The rest is about the machine then. */
  madeAt: number;
  size: MachineSize;
  lastAnswer: string | null;
  project: ProjectMark | null;
}

/** What the row of a machine says about its states. */
export interface MachineNow {
  threadId: string | null;
  ref: string | null;
  madeAt: number;
  /** The state that is what lies there now. Null: something was done since. */
  same: string | null;
  undo: string | null;
  wentBackAt: number | null;
  lastAnswer: string | null;
}

/** All words for going back that does not work. */
export const NOT_BACK = {
  answers: 'An answer is being written. Stop it or wait for it.',
  looks: 'The app is looking for changes in this workspace. Try again in a moment.',
  other: 'Another workspace is in use. One is awake at a time.',
  off: 'Switch the workspace on first.',
  noRoom: 'Not enough room to keep how it is now, so nothing was changed. Make room on your Mac, or tap Start fresh.',
  tooLarge: 'This workspace is too large to go back. Start fresh gives you an empty one.',
  older: 'This was kept with an older version of the workspace and cannot come back. Nothing was changed.',
  failed: 'Going back did not work. Nothing was changed.',
  gone: 'Going back to here is not possible any more.',
} as const;
export const notBack = (why: keyof typeof NOT_BACK, problem?: MachineCode): AppError =>
  new AppError({ code: ERROR_CODES.VALIDATION_ERROR, message: NOT_BACK[why], status: 409, problem });

const DAY = 24 * 60 * 60_000;
const newState = (machineId: string): string => `${machineId}-s${randomBytes(4).toString('hex')}`;
const sum = (all: readonly { bytes: number }[]): number => all.reduce((bytes, one) => bytes + one.bytes, 0);

/** After a restore its row can have an older name than the machine has. Exactly one other with this id: that is the one. */
export function otherName({ id, ref }: { id: string; ref: string | null }, there: readonly string[]): string | null {
  if (ref === null || there.includes(ref)) return null;
  const others = there.filter((one) => one.includes(id));
  return others.length === 1 ? others[0]! : null;
}

type StateRow = Omit<StateRecord, 'size' | 'project'> & { size: string; project: string | null };
const STATE = `SELECT * FROM (SELECT s.id, s.machine_id AS machineId, s.saved_at AS savedAt, s.bytes, s.made_at AS madeAt, s.size_json AS size,
    s.last_answer AS lastAnswer, s.project_json AS project, s.rowid AS nr,
    MAX(s.saved_at, COALESCE((SELECT MAX(a.started_at) FROM machine_answers a WHERE a.before_state = s.id), 0),
      COALESCE((SELECT m.went_back_at FROM machines m WHERE m.undo_state = s.id), 0)) AS usedAt
  FROM machine_states s)`;
const toState = ({ size, project, ...row }: StateRow & { nr?: number }): StateRecord => {
  delete row.nr;
  return { ...row, size: JSON.parse(size) as MachineSize, project: project ? (JSON.parse(project) as ProjectMark) : null };
};
/** The answers whose work is in a workspace: the last one, the one that this built on, and so on. */
const LINE = `WITH RECURSIVE line(id) AS (
  SELECT ? UNION SELECT a.builds_on FROM line JOIN machine_answers a ON a.message_id = line.id)
  SELECT id FROM line WHERE id IS NOT NULL`;

/** The rows, for whoever has no program at hand. */
export class StateRows {
  constructor(protected readonly db: DbClient) {}

  /** Of all workspaces or of one, the last needed first. */
  list(machineId?: string): StateRecord[] {
    const [where, ...values] = machineId === undefined ? [''] : ['WHERE machineId = ?', machineId];
    return this.db.all<StateRow>(`${STATE} ${where} ORDER BY usedAt DESC, savedAt DESC, nr DESC`, ...values).map(toState);
  }

  get(id: string): StateRecord | null {
    const row = this.db.get<StateRow>(`${STATE} WHERE id = ?`, id);
    return row ? toState(row) : null;
  }

  /** The most that they take on the Mac: those of one, or all of them. */
  bytes(machineId?: string): number {
    const of = machineId === undefined ? [] : [machineId];
    return this.db.get<{ bytes: number }>(`SELECT COALESCE(SUM(bytes), 0) AS bytes FROM machine_states ${of.length > 0 ? 'WHERE machine_id = ?' : ''}`, ...of)!.bytes;
  }

  now(machineId: string): MachineNow | null {
    return this.db.get<MachineNow>(
      `SELECT thread_id AS threadId, ref, made_at AS madeAt, same_state AS same, undo_state AS undo, went_back_at AS wentBackAt, last_answer AS lastAnswer
       FROM machines WHERE id = ?`, machineId,
    ) ?? null;
  }

  /** So much of what answers did would be taken back by going there, or nothing. */
  takes(machineId: string, state: string): { answers: number; steps: number } {
    const taken = this.lost(this.now(machineId)?.lastAnswer ?? null, state === EMPTY ? null : (this.get(state)?.lastAnswer ?? null));
    return {
      answers: taken.length,
      steps: taken.reduce((all, id) => all + this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM machine_steps WHERE message_id = ?', id)!.n, 0),
    };
  }

  /**
   * Where this leads: to before the question that this answer belongs to, or to how it was before going back. `at` is what the
   * owner reads about it. Refuses what is not of this workspace, what was not kept, and what is gone.
   */
  target(machineId: string, to: GoBack): { state: string; at: number } {
    const now = this.now(machineId);
    if (!now) throw notBack('gone');
    if ('undo' in to) {
      if (now.undo === null || now.wentBackAt === null) throw notBack('gone');
      return { state: now.undo, at: now.wentBackAt };
    }
    const answer = this.db.get<{ state: string | null; at: number }>(
      `SELECT a.before_state AS state, (SELECT MIN(b.started_at) FROM machine_answers b
         WHERE b.run_id = a.run_id AND b.machine_id = a.machine_id AND b.taken_back_at IS NULL) AS at
       FROM machine_answers a WHERE a.message_id = ? AND a.machine_id = ? AND a.taken_back_at IS NULL`, to.to, machineId,
    );
    if (!answer?.state) throw notBack('gone');
    const { state, at } = answer;
    // One that was made later was empty as well, but not before this question.
    if (state === EMPTY ? at < now.madeAt : this.get(state)?.machineId !== machineId) throw notBack('gone');
    return { state, at };
  }

  /** What is in the one line and not in the other. */
  protected lost(from: string | null, to: string | null): string[] {
    const stays = new Set(this.line(to));
    return this.line(from).filter((id) => !stays.has(id)).filter((id) => this.db.get('SELECT 1 FROM machine_answers WHERE message_id = ?', id));
  }

  protected line(last: string | null): string[] {
    return this.db.all<{ id: string }>(LINE, last).map(({ id }) => id);
  }

  protected forget(id: string): void {
    this.db.run('DELETE FROM machine_states WHERE id = ?', id);
  }
}

export interface StatesDeps {
  db: DbClient;
  store: MachineStore;
  /** One that has `states`. */
  place: Place;
  clock: Clock;
  logger: Logger;
  setup(): SetupRecord | null;
  /** On the disk of the Mac. */
  freeBytes(): Promise<number>;
  project?: Pick<Project, 'mark' | 'backTo' | 'keep'>;
  /** `MACHINE_LIMITS.saveMs`, for tests. */
  saveMs?: number;
}

/** Everything in here belongs into the row of the holder, so that never two of these run at once. */
export class MachineStates extends StateRows {
  private readonly place: PlaceStates;
  /** By machine: when it last could not be saved. */
  private readonly failedAt = new Map<string, number>();
  /** Something may lie there that no row knows. */
  private hasRest = false;

  constructor(private readonly deps: StatesDeps) {
    super(deps.db);
    if (!deps.place.states) throw new Error('This place keeps no states.');
    this.place = deps.place.states;
  }

  // Keeping

  /**
   * Keeps how it is now. The machine has to be off. Gives the state, or why there is none, and then the question is answered all
   * the same. Rejects only when `signal` ended it. `keep`: states that have to stay. `isAsked`: the owner wants to go back, and
   * then whoever asks says at the end which ones are too many.
   */
  async save(machineId: string, signal: AbortSignal, { keep = [], isAsked = false }: { keep?: readonly string[]; isAsked?: boolean } = {}): Promise<string> {
    const { place, store, clock, logger, project, saveMs = MACHINE_LIMITS.saveMs } = this.deps;
    const why = await this.whyNot(machineId, { keep, isAsked });
    if (why) return why;
    signal.throwIfAborted();
    const { ref, threadId } = store.get(machineId)!;
    const state = newState(machineId);
    try {
      // As it is, not as it was asked for: a full Mac gives a smaller disk.
      const { size } = await place.settings(ref!);
      await this.place.save(ref!, state, AbortSignal.any([signal, AbortSignal.timeout(saveMs)]));
      const bytes = await this.place.bytes(state);
      this.db.transaction(() => {
        if (store.get(machineId)?.ref !== ref) throw new Error('It is not the same workspace any more.');
        this.db.run(
          `INSERT INTO machine_states (id, machine_id, saved_at, bytes, made_at, size_json, last_answer, files_json, results_json, project_json)
           SELECT ?, id, ?, ?, made_at, ?, last_answer,
             (SELECT json_group_array(json_array(source_id, name)) FROM machine_files WHERE machine_id = m.id),
             (SELECT json_group_array(json_array(name, bytes, changed_at, digest)) FROM machine_results WHERE machine_id = m.id), ?
           FROM machines m WHERE id = ?`,
          state, clock.now(), bytes, JSON.stringify(size), markText(threadId === null ? null : (project?.mark(threadId) ?? null)), machineId,
        );
        this.db.run('UPDATE machines SET same_state = ? WHERE id = ?', state, machineId);
      });
      this.failedAt.delete(machineId);
    } catch (error) {
      this.hasRest = true;
      signal.throwIfAborted();
      this.failedAt.set(machineId, clock.now());
      logger.warn('workspace_not_kept', { machine: machineId, error: String(error) });
      return 'failed';
    }
    if (!isAsked) await this.trim(machineId);
    return state;
  }

  /** Asked before a machine goes off only for this. Null: it can be saved, and there is room for it. */
  async whyNot(machineId: string, { keep = [], isAsked = false }: { keep?: readonly string[]; isAsked?: boolean } = {}): Promise<NotKept | null> {
    const { place, store, clock } = this.deps;
    const { ref, bytes: before } = store.get(machineId) ?? { ref: null, bytes: 0 };
    if (ref === null) return 'failed';
    const bytes = await place.bytes(ref).catch(() => before);
    store.measured(machineId, bytes);
    if (bytes > MACHINE_LIMITS.stateBytes) return 'too_large';
    const failedAt = this.failedAt.get(machineId);
    if (!isAsked && failedAt !== undefined && clock.now() - failedAt < MACHINE_LIMITS.saveAgainMs) return 'failed';
    return (await this.makeRoom({ of: { machineId, more: bytes }, free: MACHINE_LIMITS.leastFreeBytes + bytes, keep, isForState: true })) ? 'no_room' : null;
  }

  // Room

  /**
   * States go before work does: those that nobody has needed for the longest time first, from all workspaces, and what Undo
   * needs last. Nothing is deleted when all of it would not be enough. `free`: on the Mac. `of`: for a workspace that is about to
   * take so much more. `isForState`: only to keep a state or to go back to one. Null: there is room.
   *
   * A state shares its files with the machine and with other states, so deleting it can give back next to nothing. That is why no
   * state goes from the disk of the Mac for another state, and why it ends for work when the rest would not be enough either.
   */
  async makeRoom(
    { free = 0, of, keep = [], isForState = false }: { free?: number; of?: { machineId: string; more: number }; keep?: readonly string[]; isForState?: boolean },
  ): Promise<NoRoom | null> {
    const { store, freeBytes } = this.deps;
    const { workspaceBytes, allBytes } = MACHINE_LIMITS;
    let left = await freeBytes();
    if (left < free && this.hasRest) {
      await this.clean();
      left = await freeBytes();
    }
    const states = this.list();
    const machines = store.list();
    const isOwn = ({ machineId }: { machineId: string }): boolean => machineId === of?.machineId;
    let own = of ? of.more + (store.get(of.machineId)?.bytes ?? 0) + sum(states.filter(isOwn)) : 0;
    let all = (of?.more ?? 0) + sum(machines) + sum(states);

    const isForUndo = new Set(machines.map(({ id }) => this.now(id)?.undo));
    const mayGo = states.filter(({ id }) => !keep.includes(id)).reverse();
    const inOrder = [...mayGo.filter(({ id }) => !isForUndo.has(id)), ...mayGo.filter(({ id }) => isForUndo.has(id))];
    if (own - sum(inOrder.filter(isOwn)) > workspaceBytes) return 'workspace_full';
    if (all - sum(inOrder) > allBytes) return 'all_full';
    if (left + (isForState ? 0 : sum(inOrder)) < free) return 'mac_full';

    const gone: StateRecord[] = [];
    const before = left;
    /** By what those that are gone have given back. */
    const isUseless = (): boolean => (left - before) * sum(inOrder) < (free - left) * sum(gone);
    while (own > workspaceBytes || all > allBytes || left < free) {
      const one = own > workspaceBytes ? inOrder.find(isOwn) : inOrder[0];
      if (!one || (own <= workspaceBytes && all <= allBytes && isUseless())) break;
      inOrder.splice(inOrder.indexOf(one), 1);
      await this.drop(one.id);
      gone.push(one);
      all -= one.bytes;
      if (isOwn(one)) own -= one.bytes;
      // What it shares with others stays where it is, so this is looked at and not worked out.
      left = await freeBytes();
    }
    this.keepBases(gone);
    return left < free ? 'mac_full' : null;
  }

  /** The newest few stay, the one for Undo beside them, and none for longer than the days that are said on the screen. */
  async trim(machineId: string, keep: readonly string[] = []): Promise<void> {
    const undo = this.now(machineId)?.undo;
    const states = this.list(machineId);
    const tooMany = states.filter(({ id }) => id !== undo).slice(MACHINE_LIMITS.statesKept);
    const before = this.deps.clock.now() - MACHINE_LIMITS.stateDays * DAY;
    const gone = states.filter((one) => !keep.includes(one.id) && (tooMany.includes(one) || one.usedAt < before));
    for (const { id } of gone) await this.drop(id);
    this.keepBases(gone);
  }

  /** Rejects when one of them is still there. Then this can be done again. */
  async dropAll(machineId: string): Promise<void> {
    const newestFirst = this.list(machineId).sort((a, b) => b.savedAt - a.savedAt);
    let isLeft = false;
    for (const { id } of newestFirst) isLeft = !(await this.drop(id)) || isLeft;
    // Those that lost their row before, or never had one.
    for (const id of await this.place.list()) if (id.startsWith(`${machineId}-s`)) isLeft = !(await this.drop(id)) || isLeft;
    this.keepBases(newestFirst);
    if (isLeft) throw new PlaceTrouble('stays_on', 'What was kept of the workspace could not be deleted. Try again.');
  }

  private async drop(id: string): Promise<boolean> {
    this.forget(id);
    try {
      await this.place.drop(id);
      return true;
    } catch (error) {
      this.hasRest = true;
      this.deps.logger.warn('workspace_state_not_deleted', { state: id, error: String(error) });
      return false;
    }
  }

  /** What was needed only to go back to these is not needed any more. */
  private keepBases(gone: readonly StateRecord[]): void {
    const { store, project, logger } = this.deps;
    for (const machineId of new Set(gone.map((one) => one.machineId))) {
      const threadId = store.get(machineId)?.threadId;
      try {
        if (threadId) project?.keep(threadId, this.list(machineId).flatMap(({ project: mark }) => mark ?? []));
      } catch (error) {
        // It only takes room. The next time one goes, it goes too.
        logger.warn('workspace_base_not_tidy', { machine: machineId, error: String(error) });
      }
    }
  }

  // Tidying up

  /**
   * At the start of the app, after the machines, and now and then. While workspaces are switched off nothing is deleted, because an
   * older backup may have been restored, and that can be taken back.
   */
  async tidy(): Promise<void> {
    if (!this.deps.setup()?.isOn) return;
    const there = new Set(await this.place.list());
    const lost = this.list().filter(({ id }) => !there.has(id));
    for (const { id } of lost) this.forget(id);
    this.keepBases(lost);
    for (const { id } of this.deps.store.list()) await this.trim(id);
    this.hasRest = true;
    await this.clean();
  }

  /** What ended saving has left, and what could not be deleted. */
  async clean(): Promise<void> {
    const setup = this.deps.setup();
    if (!this.hasRest || !setup?.isOn) return;
    try {
      const known = new Set(this.list().map(({ id }) => id));
      const unknown = (await this.place.list()).filter((id) => id.startsWith(`${setup.tag}-`) && !known.has(id));
      let isLeft = false;
      for (const id of unknown) isLeft = !(await this.drop(id)) || isLeft;
      await this.place.sweep(setup.tag);
      this.hasRest = isLeft;
    } catch (error) {
      this.deps.logger.warn('workspace_states_not_tidy', { error: String(error) });
    }
  }

  // Going back

  /** Whether `back` can work, before anything is changed for it. */
  async look(id: string): Promise<void> {
    const state = this.get(id) ?? raise(notBack('gone'));
    try {
      await this.place.look({ id: state.machineId, state: id, size: state.size });
    } catch (error) {
      if (!(error instanceof PlaceTrouble)) throw error;
      if (error.why === 'old_rules') throw notBack('older');
      if (error.why !== 'gone') throw error;
      this.forget(id);
      this.keepBases([state]);
      throw notBack('gone');
    }
  }

  /** A new machine with what was in it then. It is off, and nobody knows of it yet. */
  back(id: string, signal: AbortSignal): Promise<string> {
    const { machineId, size } = this.get(id) ?? raise(notBack('gone'));
    return this.place.back({ id: machineId, state: id, size, signal });
  }

  /**
   * Writes down that the workspace is as it was in `to`, all of it at once. `from`: what its place called it until now, `ref`: what
   * it calls it from now on. `now`: the state in which it was until now. False: it is not the one any more, and nothing changed.
   * The old machine is deleted right after, so this has to be there after a power cut, with the row of `now` that was written before.
   */
  went(machineId: string, { from, ref, to, now }: { from: string | null; ref: string | null; to: string; now: string }): boolean {
    const { project, clock } = this.deps;
    const at = clock.now();
    return this.db.durably(() => {
      const before = this.now(machineId);
      const target = to === EMPTY ? null : this.get(to);
      if (!before || before.ref !== from || (to !== EMPTY && target === null)) return false;
      // Undone at once: then it is as if nobody had gone back, and there is nothing to undo.
      const isUndone = to === before.undo && (now === EMPTY || (this.get(now)?.savedAt ?? Infinity) <= (before.wentBackAt ?? 0));
      this.db.run(
        `UPDATE machines SET ref = ?, size_json = ?, bytes = ?, made_at = ?, last_answer = ?, same_state = ?, undo_state = ?, went_back_at = ?, used_at = ?
         WHERE id = ?`,
        ref, target && JSON.stringify(target.size), target?.bytes ?? 0, target?.madeAt ?? before.madeAt, target?.lastAnswer ?? null, to, isUndone ? null : now, at, at, machineId,
      );
      this.db.run('DELETE FROM machine_files WHERE machine_id = ?', machineId);
      this.db.run('DELETE FROM machine_results WHERE machine_id = ?', machineId);
      if (target) {
        this.db.run(
          `INSERT INTO machine_files (machine_id, source_id, name) SELECT ?, value ->> 0, value ->> 1
           FROM machine_states s, json_each(s.files_json) WHERE s.id = ?`, machineId, to,
        );
        this.db.run(
          `INSERT INTO machine_results (machine_id, name, bytes, changed_at, digest) SELECT ?, value ->> 0, value ->> 1, value ->> 2, value ->> 3
           FROM machine_states s, json_each(s.results_json) WHERE s.id = ?`, machineId, to,
        );
      }
      const last = target?.lastAnswer ?? null;
      for (const id of this.lost(before.lastAnswer, last)) this.db.run('UPDATE machine_answers SET taken_back_at = ? WHERE message_id = ?', at, id);
      for (const id of this.line(last)) this.db.run('UPDATE machine_answers SET taken_back_at = NULL WHERE message_id = ?', id);
      if (isUndone) {
        this.db.run('UPDATE machines SET went_back_at = (SELECT MAX(taken_back_at) FROM machine_answers WHERE machine_id = machines.id) WHERE id = ?', machineId);
      }
      if (before.threadId !== null) project?.backTo(before.threadId, target?.project ?? null, target?.madeAt ?? before.madeAt);
      return true;
    });
  }
}

const markText = (mark: ProjectMark | null): string | null => (mark ? JSON.stringify(mark) : null);
function raise(error: Error): never {
  throw error;
}
