import type { FileReason, NotCopied } from '../../../shared/changes.js';
import type { ProjectLook } from '../../../shared/machines.js';
import type { ProviderId } from '../../../shared/types.js';
import { decidedOf, placeOf, type Decided } from '../../changes/store.js';
import type { DbClient } from '../../db/client.js';
import type { ProjectRecord } from '../../db/repo.js';
import type { OnTheWay, UnseenAnswer, VersionThere } from './types.js';

/** What went in, and what did not. */
export interface PutRecord {
  at: number;
  /** The answer for which it went in. */
  agent: ProviderId;
  messageId: string;
  files: number;
  bytes: number;
  leftOut: NotCopied;
}

export interface Wish {
  bring: boolean;
  over: string[];
}

/** Changed there and cannot come back. `digest`: of what was fetched, so that it is not fetched again. Null: it was not. */
export interface Stays {
  path: string;
  why: FileReason;
  isNew: boolean;
  digest: string | null;
  /** Whose work it can be. */
  by: Version['by'];
}

/** What the last look found, apart from what is on the card. Who may not suggest is found out each time anew. */
export interface StoredLook extends Pick<ProjectLook, 'moreStay' | 'ignored' | 'isMostGone'> {
  /** `isBeside`: what was chosen did not fit beside what waits on the card. */
  tooMany?: Omit<NonNullable<ProjectLook['tooMany']>, 'waiting'> & { isBeside?: boolean };
  stays: Stays[];
  /** Not suggested, and too many to know each of them. */
  more: { agent: ProviderId; files: number } | null;
  /** The answers that it looked after. */
  saw: string[];
}

export interface ProjectRow {
  threadId: string;
  project: string;
  /** Of the folder on the Mac. */
  path: string;
  name: string;
  state: 'wanted' | 'in' | 'out';
  yesAt: number | null;
  media: boolean;
  suggests: boolean;
  inside: string | null;
  /** `machines.made_at` of the machine in which it is, or was, or into which it was to go. */
  madeAt: number | null;
  put: PutRecord | null;
  pack: string | null;
  nr: number;
  leaves: string[];
  wish: Wish | null;
  part: string[] | null;
  unseen: UnseenAnswer[];
  look: StoredLook | null;
}

/** One file of the base. With `why` it stayed out, and there is no version that both sides have. */
export interface BaseFile {
  path: string;
  why: FileReason | null;
  /** SHA-256 of the bytes. */
  digest: string;
  bytes: number;
  mode: number;
  /** Where its text begins in the pack. Null: it is no text. */
  at: number | null;
  /** The file on the Mac when it was last read. Null: read it again. */
  stamp: string | null;
}

export type Fate = 'offered' | 'no' | 'held';
export interface Version {
  path: string;
  /** Empty: the file was deleted there. */
  digest: string;
  by: { agent: ProviderId; messageId: string }[];
  fate: Fate;
  bytes: number;
  at: number | null;
  /**
   * Of all versions of a path the last one seen is the one that is there. 0: nobody knows whether it is. -1: another one took its
   * place, and nothing that was said about it counts any more, unless the workspace goes back to it.
   */
  seenAt: number;
}

interface Row {
  thread_id: string;
  project_id: string;
  folder_path: string;
  folder_name: string;
  state: ProjectRow['state'];
  yes_at: number | null;
  media: number;
  suggests: number;
  inside: string | null;
  made_at: number | null;
  put_json: string | null;
  pack: string | null;
  nr: number;
  leaves_json: string;
  wish_json: string | null;
  part_json: string | null;
  unseen_json: string;
  look_json: string | null;
}
type FileRow = { [K in keyof BaseFile]: BaseFile[K] | null } & { path: string };
type VersionRow = Omit<Version, 'by'> & { by: string };

const parsed = <T>(json: string | null): T | null => (json === null ? null : (JSON.parse(json) as T));

const COLUMNS = {
  project: 'project_id', path: 'folder_path', name: 'folder_name', state: 'state', yesAt: 'yes_at', media: 'media', suggests: 'suggests',
  inside: 'inside', madeAt: 'made_at', put: 'put_json', pack: 'pack', nr: 'nr', leaves: 'leaves_json', wish: 'wish_json', part: 'part_json',
  unseen: 'unseen_json', look: 'look_json',
} as const satisfies Record<Exclude<keyof ProjectRow, 'threadId'>, string>;
type Values = Partial<Omit<ProjectRow, 'threadId'>>;

const stored = (value: Values[keyof Values]): string | number | null =>
  value === null || value === undefined ? null : typeof value === 'object' ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value;

const FILE = 'path, why, digest, bytes, mode, at, stamp';
/** What counts now at `nr`, or did when that was the number. */
const COUNTED = 'from_nr <= ? AND (to_nr IS NULL OR to_nr > ?)';

const ON_THE_WAY = "fate = 'held' AND by_json = '[]'";
/** One of these answers has made it, or had a part in it. */
const IS_BY = "EXISTS (SELECT 1 FROM json_each(by_json) b, json_each(?) a WHERE b.value ->> 'messageId' = a.value ->> 'messageId')";

const toFile = ({ path, why, digest, bytes, mode, at, stamp }: FileRow): BaseFile => ({
  path, why, digest: digest ?? '', bytes: bytes ?? 0, mode: mode ?? 0, at, stamp,
});

const toVersion = (row: VersionRow): Version => ({ ...row, by: JSON.parse(row.by) as Version['by'] });

/** The tables of the projects in workspaces. Decides nothing. */
export class ProjectRows {
  constructor(private readonly db: DbClient) {}

  transaction = <T>(work: () => T): T => this.db.transaction(work);
  durably = <T>(work: () => T): T => this.db.durably(work);

  get(threadId: string): ProjectRow | null {
    const row = this.db.get<Row>('SELECT * FROM machine_projects WHERE thread_id = ?', threadId);
    return row ? {
      threadId, project: row.project_id, path: row.folder_path, name: row.folder_name, state: row.state, yesAt: row.yes_at,
      media: row.media === 1, suggests: row.suggests === 1, inside: row.inside, madeAt: row.made_at, put: parsed(row.put_json), pack: row.pack,
      nr: row.nr, leaves: parsed<string[]>(row.leaves_json) ?? [], wish: parsed(row.wish_json), part: parsed(row.part_json),
      unseen: parsed<UnseenAnswer[]>(row.unseen_json) ?? [], look: parsed(row.look_json),
    } : null;
  }

  all(): string[] {
    return this.db.all<{ id: string }>('SELECT thread_id AS id FROM machine_projects').map(({ id }) => id);
  }

  /** A row in which nothing is chosen yet, if there is none. */
  begin(threadId: string, { id, path, name }: Pick<ProjectRecord, 'id' | 'path' | 'name'>): void {
    this.db.run(
      "INSERT INTO machine_projects (thread_id, project_id, folder_path, folder_name, state) VALUES (?, ?, ?, ?, 'out') ON CONFLICT (thread_id) DO NOTHING",
      threadId, id, path, name,
    );
  }

  /** Only what is named. Whatever else writes into this row at the same time keeps what it wrote. */
  set(threadId: string, values: Values): void {
    const names = Object.keys(values) as (keyof Values)[];
    this.db.run(
      `UPDATE machine_projects SET ${names.map((name) => `${COLUMNS[name]} = ?`).join(', ')} WHERE thread_id = ?`,
      ...names.map((name) => stored(values[name])), threadId,
    );
  }

  drop(threadId: string): void {
    this.db.run('DELETE FROM machine_projects WHERE thread_id = ?', threadId);
  }

  // The base

  /** What the Mac and the workspace have in common now, or had when `nr` was the number. */
  base(threadId: string, nr?: number): Map<string, BaseFile> {
    const rows = nr === undefined
      ? this.db.all<FileRow>(`SELECT ${FILE} FROM machine_project_files WHERE thread_id = ? AND to_nr IS NULL`, threadId)
      : this.db.all<FileRow>(`SELECT ${FILE} FROM machine_project_files WHERE thread_id = ? AND ${COUNTED}`, threadId, nr, nr);
    return new Map(rows.map((row) => [row.path, toFile(row)]));
  }

  /** Whether anybody still knows the base of that time. */
  hasBase(threadId: string, nr: number): boolean {
    return this.db.get(`SELECT 1 FROM machine_project_files WHERE thread_id = ? AND ${COUNTED} LIMIT 1`, threadId, nr, nr) !== undefined;
  }

  /** Every file that is in the base or was in it, such as one that was deleted since. */
  everInBase(threadId: string): Set<string> {
    return new Set(this.db.all<{ path: string }>(
      'SELECT DISTINCT path FROM machine_project_files WHERE thread_id = ? AND why IS NULL', threadId,
    ).map(({ path }) => path));
  }

  countBase(threadId: string): { files: number; bytes: number } {
    return this.db.get<{ files: number; bytes: number }>(
      'SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM machine_project_files WHERE thread_id = ? AND to_nr IS NULL AND why IS NULL', threadId,
    )!;
  }

  private add(threadId: string, nr: number, { path, why, digest, bytes, mode, at, stamp }: BaseFile): void {
    this.db.run(
      `INSERT INTO machine_project_files (thread_id, from_nr, ${FILE}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      threadId, nr, path, why, ...(why === null ? [digest, bytes, mode, at] : [null, null, null, null]), stamp,
    );
  }

  /** From now on nothing else is the base. The rows of before stay under their numbers. */
  startBase(threadId: string, files: Iterable<BaseFile>): void {
    this.db.transaction(() => {
      const nr = this.nextNr(threadId);
      this.db.run('UPDATE machine_project_files SET to_nr = ? WHERE thread_id = ? AND to_nr IS NULL', nr, threadId);
      for (const file of files) this.add(threadId, nr, file);
    });
  }

  /** `now` null: neither side has this file any more. */
  moveBase(threadId: string, files: readonly { path: string; now: BaseFile | null }[]): void {
    if (files.length === 0) return;
    this.db.transaction(() => {
      const nr = this.nextNr(threadId);
      for (const { path, now } of files) {
        this.db.run('UPDATE machine_project_files SET to_nr = ? WHERE thread_id = ? AND path = ? AND to_nr IS NULL', nr, threadId, path);
        if (now) this.add(threadId, nr, now);
      }
    });
  }

  private nextNr(threadId: string): number {
    this.db.run('UPDATE machine_projects SET nr = nr + 1 WHERE thread_id = ?', threadId);
    return this.db.get<{ nr: number }>('SELECT nr FROM machine_projects WHERE thread_id = ?', threadId)!.nr;
  }

  /** The files on the Mac were read again and are what they were. With `why` they still stay out. */
  restamp(threadId: string, files: Iterable<Pick<BaseFile, 'path' | 'why' | 'digest' | 'mode'> & { stamp: string }>): void {
    this.db.transaction(() => {
      for (const { path, why, digest, mode, stamp } of files) {
        this.db.run(
          `UPDATE machine_project_files SET stamp = ?, mode = CASE WHEN why IS NULL THEN ? END
             WHERE thread_id = ? AND path = ? AND to_nr IS NULL AND why IS ? AND COALESCE(digest, '') = ?`,
          stamp, mode, threadId, path, why, digest,
        );
      }
    });
  }

  /**
   * Rows of other times go. What an undo on the card goes back to stays as well, and that something was undone. `there`: what the
   * workspace can go back to. `unseen`: answers after which somebody would look once more then.
   */
  keepOnly(threadId: string, nrs: readonly number[], there: readonly VersionThere[], unseen: readonly UnseenAnswer[]): void {
    this.db.run(
      `DELETE FROM machine_project_versions WHERE thread_id = ? AND seen_at < 0
         AND (path, digest) NOT IN (SELECT value ->> 'path', value ->> 'digest' FROM json_each(?)) AND NOT ${IS_BY}
         AND (path, digest) NOT IN (SELECT f.path, f.inside_digest FROM changed_files f JOIN change_sets s ON s.id = f.set_id
           WHERE s.thread_id = ? AND s.status = 'undone' AND f.inside_digest IS NOT NULL)`,
      threadId, JSON.stringify(there), JSON.stringify(unseen), threadId,
    );
    this.db.run(
      `DELETE FROM machine_project_files WHERE thread_id = ? AND to_nr IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value >= from_nr AND value < to_nr)
         AND NOT EXISTS (SELECT 1 FROM changed_files f JOIN change_sets s ON s.id = f.set_id
           WHERE s.thread_id = machine_project_files.thread_id AND s.status <> 'undone' AND f.path = machine_project_files.path AND f.base_digest = machine_project_files.digest)`,
      threadId, JSON.stringify(nrs),
    );
  }

  forgetBase(threadId: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM machine_project_files WHERE thread_id = ?', threadId);
      this.db.run('DELETE FROM machine_project_versions WHERE thread_id = ?', threadId);
    });
  }

  /** Where each content that is known here begins in the pack. */
  places(threadId: string): Map<string, number> {
    const rows = this.db.all<{ digest: string; at: number }>(
      `SELECT digest, at FROM machine_project_files WHERE thread_id = ? AND at IS NOT NULL
       UNION SELECT digest, at FROM machine_project_versions WHERE thread_id = ? AND at IS NOT NULL`, threadId, threadId,
    );
    return new Map(rows.map(({ digest, at }) => [digest, at]));
  }

  // Versions that are not in the base

  /** The time for what is seen now. Later than all others, also when the clock stands still or was put back. */
  nextSeen(threadId: string, now: number): number {
    const { last } = this.db.get<{ last: number | null }>('SELECT MAX(seen_at) AS last FROM machine_project_versions WHERE thread_id = ?', threadId)!;
    return Math.max(now, (last ?? 0) + 1);
  }

  /** This one is there, and no other. */
  sawVersion(threadId: string, path: string, digest: string, seenAt: number): void {
    this.onlyVersion(threadId, path, digest);
    this.db.run('UPDATE machine_project_versions SET seen_at = ? WHERE thread_id = ? AND path = ? AND digest = ?', seenAt, threadId, path, digest);
  }

  setFate(threadId: string, path: string, digest: string, fate: Fate): void {
    this.db.run('UPDATE machine_project_versions SET fate = ? WHERE thread_id = ? AND path = ? AND digest = ?', fate, threadId, path, digest);
  }

  /** Whether the owner does not want this version, by now. One that was replaced by another is something new when it is written again. */
  isUnwanted(threadId: string, path: string, digest: string): boolean {
    return this.db.get("SELECT 1 AS one FROM machine_project_versions WHERE thread_id = ? AND path = ? AND digest = ? AND fate = 'no' AND seen_at >= 0", threadId, path, digest) !== undefined;
  }

  /** It is on the card now, unless the owner has decided about it meanwhile. */
  cameOut(threadId: string, path: string, digest: string): void {
    this.db.run("UPDATE machine_project_versions SET fate = 'offered' WHERE thread_id = ? AND path = ? AND digest = ? AND fate = 'held'", threadId, path, digest);
  }

  /**
   * All that still count, the last one seen of each path at the end. `unseen`: answers after which somebody looks now. When the
   * workspace went back, somebody has looked after them before, and what was said about their work then counts.
   */
  versions(threadId: string, unseen: readonly UnseenAnswer[] = []): Version[] {
    return this.db.all<VersionRow>(
      `SELECT path, digest, by_json AS "by", fate, bytes, at, seen_at AS seenAt FROM machine_project_versions
         WHERE thread_id = ? AND (seen_at >= 0 OR ${IS_BY}) ORDER BY seen_at, path`, threadId, JSON.stringify(unseen),
    ).map(toVersion);
  }

  /** The workspace went back, and these are in there again as they were then: with those who made them, and with what was decided about them. */
  areThere(threadId: string, files: readonly VersionThere[], seenAt: number): void {
    for (const { path, digest } of files) {
      this.db.run('UPDATE machine_project_versions SET seen_at = ? WHERE thread_id = ? AND path = ? AND digest = ?', seenAt, threadId, path, digest);
    }
  }

  /** The version of each path that was there at the last look, where it is another one than in the base. */
  inside(threadId: string): Map<string, Version> {
    const rows = this.db.all<VersionRow>(
      `SELECT v.path, v.digest, v.by_json AS "by", v.fate, v.bytes, v.at, v.seen_at AS seenAt FROM machine_project_versions v
         LEFT JOIN machine_project_files f ON f.thread_id = v.thread_id AND f.path = v.path AND f.to_nr IS NULL
         WHERE v.thread_id = ? AND v.seen_at > 0 AND v.digest <> COALESCE(f.digest, '')
           AND v.seen_at = (SELECT MAX(seen_at) FROM machine_project_versions WHERE thread_id = v.thread_id AND path = v.path) ORDER BY v.path`, threadId,
    );
    return new Map(rows.map((row) => [row.path, toVersion(row)]));
  }

  saveVersion(threadId: string, { path, digest, by, fate, bytes, at, seenAt }: Version): void {
    this.db.run(
      `INSERT OR REPLACE INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      threadId, path, digest, JSON.stringify(by), fate, bytes, at, seenAt,
    );
  }

  /** What else was once seen of this path is not there any more. One that is or was on the card is still needed for an undo. */
  onlyVersion(threadId: string, path: string, digest: string): void {
    this.over(threadId, 'path = ? AND digest <> ?', path, digest);
  }

  /** They count again only when the workspace goes back to them. What was on its way from the Mac is no version of anybody. */
  private over(threadId: string, which: string, ...values: string[]): void {
    this.db.run(`DELETE FROM machine_project_versions WHERE thread_id = ? AND ${which} AND ${ON_THE_WAY}`, threadId, ...values);
    this.db.run(`UPDATE machine_project_versions SET seen_at = -1 WHERE thread_id = ? AND ${which} AND fate <> 'offered'`, threadId, ...values);
  }

  /** The path is like the base. The version that is the base now stays the last one seen, so that an undo on the card finds it. */
  sawBase(threadId: string, path: string, digest: string, seenAt: number): void {
    this.onlyVersion(threadId, path, digest);
    this.db.run(
      'UPDATE machine_project_versions SET seen_at = CASE WHEN digest = ? THEN ? ELSE MIN(seen_at, 0) END WHERE thread_id = ? AND path = ?', digest, seenAt, threadId, path,
    );
  }

  /** Nothing of what was found before is in the new copy. What is or was on the card is still needed for an undo. */
  startVersions(threadId: string): void {
    this.over(threadId, 'TRUE');
    this.doubtVersions(threadId);
  }

  dropVersion(threadId: string, path: string, digest: string): void {
    this.db.run('DELETE FROM machine_project_versions WHERE thread_id = ? AND path = ? AND digest = ?', threadId, path, digest);
  }

  /** Something that cannot come back is there now, and none of these. */
  doubtVersion(threadId: string, path: string): void {
    this.over(threadId, 'path = ?', path);
    this.db.run('UPDATE machine_project_versions SET seen_at = 0 WHERE thread_id = ? AND path = ? AND seen_at > 0', threadId, path);
  }

  /** Whether any of them is still there has to be looked at anew. */
  doubtVersions(threadId: string): void {
    this.db.run('UPDATE machine_project_versions SET seen_at = 0 WHERE thread_id = ? AND seen_at > 0', threadId);
  }

  /** What the owner did not want is offered once more, still under the names of those who made it. */
  offerAgain(threadId: string): void {
    this.db.run("UPDATE machine_project_versions SET fate = 'offered' WHERE thread_id = ? AND fate = 'no' AND seen_at >= 0", threadId);
  }

  /** Whether the owner has once applied exactly this change of a file. `not`: in none of these sets. */
  wasApplied(threadId: string, path: string, baseDigest: string, insideDigest: string, not: readonly string[] = []): boolean {
    return decidedOf(this.db, threadId, 'applied', { path }).some(({ set, base, inside }) => base === baseDigest && inside === insideDigest && !not.includes(set));
  }

  /** The sets of changes that are in the folder on the Mac now. */
  appliedSets(threadId: string): string[] {
    return this.db.all<{ id: string }>(
      `SELECT s.id FROM change_sets s JOIN machine_projects p ON p.thread_id = s.thread_id AND p.folder_path = s.folder_path
         WHERE s.thread_id = ? AND s.status = 'applied' ORDER BY s.number`, threadId,
    ).map(({ id }) => id);
  }

  /** What those of these sets have changed that were taken back on the Mac since, in the order in which that was done. */
  undoneOf = (threadId: string, sets: readonly string[]): Decided[] => decidedOf(this.db, threadId, 'undone', { sets });

  /** Where the text of a version is kept. Undefined: nowhere. */
  placeOf = (threadId: string, path: string, digest: string): { bytes: number; at: number } | undefined => placeOf(this.db, threadId, path, digest);

  // On the way from the Mac

  /**
   * Written down before they are sent, because the app can end before it says that they went in. They have no names, and nobody
   * can say that an AI has made them. A version that an AI has made as well stays its own.
   */
  onTheWay(threadId: string, files: Iterable<OnTheWay>): void {
    this.db.transaction(() => {
      for (const { path, digest, bytes } of files) {
        this.db.run(
          `INSERT INTO machine_project_versions (thread_id, path, digest, by_json, fate, bytes, at, seen_at) VALUES (?, ?, ?, '[]', 'held', ?, NULL, 0)
             ON CONFLICT DO UPDATE SET by_json = '[]', fate = 'held', at = NULL, seen_at = 0 WHERE seen_at < 0`, threadId, path, digest, bytes,
        );
      }
    });
  }

  /** Those of which nobody knows whether they went in. */
  wereOnTheWay(threadId: string): OnTheWay[] {
    return this.db.all(`SELECT path, digest, bytes FROM machine_project_versions WHERE thread_id = ? AND ${ON_THE_WAY} ORDER BY path`, threadId);
  }

  /** Without `paths` all of them. */
  areThrough(threadId: string, paths?: readonly string[]): void {
    this.db.run(
      `DELETE FROM machine_project_versions WHERE thread_id = ? AND ${ON_THE_WAY} AND (? IS NULL OR path IN (SELECT value FROM json_each(?)))`,
      threadId, ...(paths ? [JSON.stringify(paths), JSON.stringify(paths)] : [null, '[]']),
    );
  }

  // Answers

  /** Somebody has looked after these. Others may have begun meanwhile. */
  seen(threadId: string, answers: readonly UnseenAnswer[]): void {
    const over = new Set(answers.map(({ messageId }) => messageId));
    this.db.transaction(() => {
      const row = this.get(threadId);
      if (row) this.set(threadId, { unseen: row.unseen.filter(({ messageId }) => !over.has(messageId)) });
    });
  }

  /** Whose work was the last in this machine. */
  lastAnswer(machineId: string): UnseenAnswer | null {
    return this.db.get<UnseenAnswer>(
      `SELECT a.run_id AS runId, a.message_id AS messageId, a.agent_id AS agent FROM machines m
         JOIN machine_answers a ON a.message_id = m.last_answer WHERE m.id = ?`, machineId,
    ) ?? null;
  }

  /** When the answer before this one ended there. */
  endOfLastAnswer(machineId: string, messageId: string): number {
    return this.db.get<{ at: number | null }>(
      'SELECT MAX(COALESCE(ended_at, started_at)) AS at FROM machine_answers WHERE machine_id = ? AND message_id <> ?', machineId, messageId,
    )?.at ?? 0;
  }
}
