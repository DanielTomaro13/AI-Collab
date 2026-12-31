import crypto from 'node:crypto';
import type {
  ChangedFile,
  ChangeSet,
  ChangeSetStatus,
  FileReason,
  NotCopied,
} from '../../shared/changes.js';
import type { ProviderId } from '../../shared/types.js';
import type { DbClient } from '../db/client.js';

/** One row of `change_sets`. */
export interface StoredSet {
  number: number;
  id: string;
  /** Null once the conversation is deleted. */
  threadId: string | null;
  runId: string;
  folderPath: string;
  folderName: string;
  status: ChangeSetStatus;
  notCopied: NotCopied;
  madeFolders: string[];
  plainDisk: boolean;
  note: ChangeSet['note'];
  createdAt: number;
  decidedAt: number | null;
  textsRemovedAt: number | null;
  /** Null when no change in it comes from a workspace. */
  workspace: NonNullable<ChangeSet['workspace']> | null;
}

/** What is known about a changed file without its texts. */
export interface StoredFileInfo {
  path: string;
  kind: ChangedFile['kind'];
  mode: number | null;
  digest: string;
  /** The version the owner looked at. */
  seenDigest: string | null;
  leftOut: boolean;
  state: ChangedFile['state'];
  problem: FileReason | null;
  added: number;
  removed: number;
  marks: ChangedFile['marks'];
  by: ChangedFile['by'];
  checks: Array<{ agent: ProviderId; digest: string }>;
  findings: Array<{ agent: ProviderId; problem: string; digest: string; solvedBy: ProviderId | null }>;
  /**
   * SHA-256 of the file in the base of the project and in the workspace, empty where there is no such file. Null: this change is
   * not in a workspace.
   */
  baseDigest: string | null;
  insideDigest: string | null;
}

/** One row of `changed_files`. */
export interface StoredFile extends StoredFileInfo {
  before: string | null;
  after: string | null;
}

interface SetRow {
  number: number;
  id: string;
  thread_id: string | null;
  run_id: string;
  folder_path: string;
  folder_name: string;
  status: ChangeSetStatus;
  not_copied_json: string;
  made_folders_json: string;
  plain_disk: number;
  note_json: string | null;
  created_at: number;
  decided_at: number | null;
  texts_removed_at: number | null;
  /** Missing in data that an older version of the app left. Restoring a backup reads that as it is. */
  workspace_json?: string | null;
}

interface FileInfoRow {
  path: string;
  kind: ChangedFile['kind'];
  mode: number | null;
  digest: string;
  seen_digest: string | null;
  left_out: number;
  state: ChangedFile['state'];
  problem: FileReason | null;
  added: number;
  removed: number;
  marks_json: string;
  by_json: string;
  checks_json: string;
  findings_json: string;
  base_digest?: string | null;
  inside_digest?: string | null;
}
type FileRow = FileInfoRow & { before_text: string | null; after_text: string | null };

const INFO =
  'path, kind, mode, digest, seen_digest, left_out, state, problem, added, removed, marks_json, by_json, checks_json, findings_json, base_digest, inside_digest';

const toSet = (row: SetRow): StoredSet => ({
  number: row.number,
  id: row.id,
  threadId: row.thread_id,
  runId: row.run_id,
  folderPath: row.folder_path,
  folderName: row.folder_name,
  status: row.status,
  notCopied: JSON.parse(row.not_copied_json) as NotCopied,
  madeFolders: JSON.parse(row.made_folders_json) as string[],
  plainDisk: row.plain_disk === 1,
  note: row.note_json === null ? null : (JSON.parse(row.note_json) as ChangeSet['note']),
  createdAt: row.created_at,
  decidedAt: row.decided_at,
  textsRemovedAt: row.texts_removed_at,
  workspace: row.workspace_json ? (JSON.parse(row.workspace_json) as StoredSet['workspace']) : null,
});

const toInfo = (row: FileInfoRow): StoredFileInfo => ({
  path: row.path,
  kind: row.kind,
  mode: row.mode,
  digest: row.digest,
  seenDigest: row.seen_digest,
  leftOut: row.left_out === 1,
  state: row.state,
  problem: row.problem,
  added: row.added,
  removed: row.removed,
  marks: JSON.parse(row.marks_json) as StoredFile['marks'],
  by: JSON.parse(row.by_json) as StoredFile['by'],
  checks: JSON.parse(row.checks_json) as StoredFile['checks'],
  findings: JSON.parse(row.findings_json) as StoredFile['findings'],
  baseDigest: row.base_digest ?? null,
  insideDigest: row.inside_digest ?? null,
});
const toFile = (row: FileRow): StoredFile => ({ ...toInfo(row), before: row.before_text, after: row.after_text });

/** One change as it is in a workspace. */
type Inside = { path: string; baseDigest: string; insideDigest: string };
/** Such as `swap.ts` gives to a file that was not there. */
const NEW_FILE_MODE = 0o644;

/** SHA-256 of a file with this text. Empty: there is no such file. */
const digestOfText = (text: string | null): string => (text === null ? '' : crypto.createHash('sha256').update(text).digest('hex'));

/** Which version of a file the owner has applied, and on top of which one. A change that was in no workspace is told by its texts. */
export function appliedOf(db: DbClient, threadId: string, path: string): Array<{ base: string; inside: string }> {
  return db.all<{ base: string | null; inside: string | null; before: string | null; after: string | null }>(
    `SELECT f.base_digest AS base, f.inside_digest AS inside, f.before_text AS before, f.after_text AS after
       FROM changed_files f JOIN change_sets s ON s.id = f.set_id
       WHERE s.thread_id = ? AND s.status = 'applied' AND f.path = ? AND (f.inside_digest IS NOT NULL OR s.texts_removed_at IS NULL)`, threadId, path,
  ).map(({ base, inside, before, after }) => ({ base: base ?? digestOfText(before), inside: inside ?? digestOfText(after) }));
}

/** page-2 comes before page-10. */
const byName = new Intl.Collator('en', { numeric: true });

/** The tables of suggested changes. Decides nothing; several calls that belong together need a transaction. */
export class ChangeStore {
  constructor(private readonly db: DbClient) {}

  set(id: string): StoredSet | null {
    const row = this.db.get<SetRow>('SELECT * FROM change_sets WHERE id = ?', id);
    return row ? toSet(row) : null;
  }

  openSet(threadId: string): StoredSet | null {
    const row = this.db.get<SetRow>("SELECT * FROM change_sets WHERE thread_id = ? AND status = 'open'", threadId);
    return row ? toSet(row) : null;
  }

  setsOf(threadId: string): StoredSet[] {
    return this.db.all<SetRow>('SELECT * FROM change_sets WHERE thread_id = ? ORDER BY number', threadId).map(toSet);
  }

  /** Sets that are being written right now, or whose writing was interrupted. */
  unfinished(): StoredSet[] {
    return this.db
      .all<SetRow>("SELECT * FROM change_sets WHERE status IN ('applying', 'undoing') ORDER BY number")
      .map(toSet);
  }

  /** What is in a real folder, or partly, newest first, with the name of the conversation. */
  written(): Array<StoredSet & { conversation: string | null; files: number }> {
    return this.db
      .all<SetRow & { title: string | null; files: number }>(
        `SELECT s.*, t.title, (SELECT COUNT(*) FROM changed_files f WHERE f.set_id = s.id) AS files
         FROM change_sets s LEFT JOIN threads t ON t.id = s.thread_id
         WHERE s.status IN ('applying', 'applied', 'undoing') ORDER BY s.decided_at DESC, s.number DESC`,
      )
      .map((row) => ({ ...toSet(row), conversation: row.title, files: Number(row.files) }));
  }

  createSet(o: Pick<StoredSet, 'threadId' | 'runId' | 'folderPath' | 'folderName' | 'notCopied' | 'workspace'> & { now: number }): string {
    const id = crypto.randomUUID();
    this.db.run(
      `INSERT INTO change_sets (id, thread_id, run_id, folder_path, folder_name, status, not_copied_json, created_at, workspace_json)
       VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
      id, o.threadId, o.runId, o.folderPath, o.folderName, JSON.stringify(o.notCopied), o.now,
      o.workspace && JSON.stringify(o.workspace),
    );
    return id;
  }

  /** Everything but `workspace`, which `saveWorkspace` keeps. */
  saveSet(set: StoredSet): void {
    this.db.run(
      `UPDATE change_sets SET run_id = ?, status = ?, not_copied_json = ?, made_folders_json = ?, plain_disk = ?,
         note_json = ?, decided_at = ? WHERE id = ?`,
      set.runId, set.status, JSON.stringify(set.notCopied), JSON.stringify(set.madeFolders), set.plainDisk ? 1 : 0,
      set.note && JSON.stringify(set.note), set.decidedAt, set.id,
    );
  }

  saveWorkspace(id: string, workspace: StoredSet['workspace']): void {
    this.db.run('UPDATE change_sets SET workspace_json = ? WHERE id = ?', workspace && JSON.stringify(workspace), id);
  }

  dropSet(id: string): void {
    this.db.run('DELETE FROM change_sets WHERE id = ?', id);
  }

  infos(setId: string): StoredFileInfo[] {
    return this.db
      .all<FileInfoRow>(`SELECT ${INFO} FROM changed_files WHERE set_id = ? ORDER BY path`, setId)
      .map(toInfo)
      .sort((a, b) => byName.compare(a.path, b.path));
  }

  files(setId: string): StoredFile[] {
    return this.db.all<FileRow>('SELECT * FROM changed_files WHERE set_id = ? ORDER BY path', setId).map(toFile);
  }

  file(setId: string, path: string): StoredFile | null {
    const row = this.db.get<FileRow>('SELECT * FROM changed_files WHERE set_id = ? AND path = ?', setId, path);
    return row ? toFile(row) : null;
  }

  saveFile(setId: string, file: StoredFile): void {
    this.db.run(
      `INSERT OR REPLACE INTO changed_files (set_id, before_text, after_text, ${INFO})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      setId, file.before, file.after, file.path, file.kind, file.mode, file.digest, file.seenDigest, file.leftOut ? 1 : 0,
      file.state, file.problem, file.added, file.removed, JSON.stringify(file.marks), JSON.stringify(file.by),
      JSON.stringify(file.checks), JSON.stringify(file.findings), file.baseDigest, file.insideDigest,
    );
  }

  saveMode(setId: string, path: string, mode: number | null): void {
    this.db.run('UPDATE changed_files SET mode = ? WHERE set_id = ? AND path = ?', mode, setId, path);
  }

  dropFile(setId: string, path: string): void {
    this.db.run('DELETE FROM changed_files WHERE set_id = ? AND path = ?', setId, path);
  }

  moveFile(from: string, to: string, path: string): void {
    this.db.run('UPDATE changed_files SET set_id = ? WHERE set_id = ? AND path = ?', to, from, path);
  }

  moveAll(from: string, to: string): void {
    this.db.run('UPDATE changed_files SET set_id = ? WHERE set_id = ?', to, from);
  }

  /** How many files of a set wait for the owner. */
  waiting(setId: string): number {
    return Number(
      this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM changed_files WHERE set_id = ? AND left_out = 0', setId)!.n,
    );
  }

  /** Deleted and new files of a set with the same text. */
  moves(setId: string): Array<{ from: string; to: string }> {
    const pairs = this.db.all<{ from: string; to: string }>(
      `SELECT d.path AS "from", n.path AS "to" FROM changed_files d JOIN changed_files n
         ON n.set_id = d.set_id AND n.kind = 'new' AND n.after_text = d.before_text AND n.left_out = d.left_out
       WHERE d.set_id = ? AND d.kind = 'deleted' AND d.before_text <> '' ORDER BY d.path, n.path`,
      setId,
    );
    const taken = new Set<string>();
    return pairs.filter(({ from, to }) => {
      if (taken.has(`-${from}`) || taken.has(`+${to}`)) return false;
      taken.add(`-${from}`).add(`+${to}`);
      return true;
    });
  }

  /** From now on exactly these changes of a set are in the workspace. */
  setInside(setId: string, files: readonly Inside[]): void {
    this.db.run('UPDATE changed_files SET base_digest = NULL, inside_digest = NULL WHERE set_id = ?', setId);
    for (const { path, baseDigest, insideDigest } of files) {
      this.db.run(
        'UPDATE changed_files SET base_digest = ?, inside_digest = ? WHERE set_id = ? AND path = ?',
        baseDigest, insideDigest, setId, path,
      );
    }
  }

  /** The workspace is as it was once, with these files. A change on the card is in there only when it is the same as one of them. */
  wentBack(setId: string, files: readonly Inside[]): void {
    this.setInside(setId, files.filter(({ path, insideDigest }) => {
      const file = this.file(setId, path);
      return file !== null && (file.insideDigest ?? digestOfText(file.after)) === insideDigest;
    }));
  }

  /** Whether the owner did not want this version of a file in the workspace. */
  isUnwanted(threadId: string, path: string, insideDigest: string): boolean {
    return (
      this.db.get(
        "SELECT 1 FROM machine_project_versions WHERE thread_id = ? AND path = ? AND digest = ? AND fate = 'no' AND seen_at >= 0",
        threadId, path, insideDigest,
      ) !== undefined
    );
  }

  /**
   * What the owner decided about a set counts for the project in the workspace as well, and belongs into the same transaction.
   * What was applied is from now on the version that both sides have in common, and what was undone is so no more. A version that
   * was put back or thrown away does not come again by itself, and neither does one that another one was applied instead of. When
   * something there is not as it was when the change was found, the base stays: the next look compares anew.
   */
  settle(set: Pick<StoredSet, 'id' | 'threadId' | 'folderPath'>, how: 'applied' | 'undone' | 'thrown_away'): void {
    if (set.threadId === null) return;
    const project = this.db.get<{ nr: number }>(
      "SELECT nr FROM machine_projects WHERE thread_id = ? AND state = 'in' AND folder_path = ?",
      set.threadId, set.folderPath,
    );
    if (!project) return;
    const nr = Number(project.nr) + 1;
    let isMoved = false;
    for (const { path, mode, baseDigest, insideDigest } of this.infos(set.id)) {
      if (how === 'applied') this.othersAreOver(set.threadId, path);
      if (baseDigest === null || insideDigest === null) {
        // It is not in there now, but it is again when the owner undoes going back.
        if (how !== 'applied') this.unwanted(set.threadId, path, digestOfText(this.file(set.id, path)!.after));
        continue;
      }
      if (this.baseOf(set.threadId, path) !== (how === 'undone' ? insideDigest : baseDigest)) continue;
      if (how !== 'thrown_away') {
        const digest = how === 'undone' ? baseDigest : insideDigest;
        const text = digest === '' ? null : this.packed(set.threadId, path, digest);
        if (text === undefined) continue;
        this.db.run(
          'UPDATE machine_project_files SET to_nr = ? WHERE thread_id = ? AND path = ? AND to_nr IS NULL',
          nr, set.threadId, path,
        );
        if (text) {
          this.db.run(
            'INSERT INTO machine_project_files (thread_id, path, from_nr, digest, bytes, mode, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            set.threadId, path, nr, digest, text.bytes, mode ?? NEW_FILE_MODE, text.at,
          );
        }
        isMoved = true;
      }
      if (how !== 'applied') this.unwanted(set.threadId, path, insideDigest);
    }
    if (isMoved) this.db.run('UPDATE machine_projects SET nr = ? WHERE thread_id = ?', nr, set.threadId);
  }

  private unwanted(threadId: string, path: string, digest: string): void {
    this.db.run("UPDATE machine_project_versions SET fate = 'no' WHERE thread_id = ? AND path = ? AND digest = ?", threadId, path, digest);
  }

  /**
   * What else was suggested for this file, and never applied, is older than what the owner took. It counts only when it is there
   * now or when the workspace goes back to it. When an AI writes the same once more, that is something new.
   */
  private othersAreOver(threadId: string, path: string): void {
    this.db.run(
      `UPDATE machine_project_versions SET fate = 'no', seen_at = CASE WHEN seen_at > 0 AND seen_at =
           (SELECT MAX(seen_at) FROM machine_project_versions v WHERE v.thread_id = machine_project_versions.thread_id AND v.path = machine_project_versions.path)
         THEN seen_at ELSE -1 END
         WHERE thread_id = ? AND path = ? AND fate = 'offered' AND digest NOT IN (SELECT value FROM json_each(?))`,
      threadId, path, JSON.stringify(appliedOf(this.db, threadId, path).map(({ inside }) => inside)),
    );
  }

  /** Which version is in the base now. Empty: there is no such file. Null: it stayed out. */
  private baseOf(threadId: string, path: string): string | null {
    const row = this.db.get<{ digest: string | null }>(
      'SELECT digest FROM machine_project_files WHERE thread_id = ? AND path = ? AND to_nr IS NULL',
      threadId, path,
    );
    return row ? row.digest : '';
  }

  /** Where the text of a version lies that was in the base once, or that was found in the workspace. */
  private packed(threadId: string, path: string, digest: string): { bytes: number; at: number } | undefined {
    return this.db.get<{ bytes: number; at: number }>(
      `SELECT bytes, at FROM machine_project_files WHERE thread_id = ? AND path = ? AND digest = ? AND at IS NOT NULL
       UNION ALL SELECT bytes, at FROM machine_project_versions WHERE thread_id = ? AND path = ? AND digest = ? AND at IS NOT NULL
       LIMIT 1`,
      threadId, path, digest, threadId, path, digest,
    );
  }

  /** The list of files stays, their texts go. */
  removeTexts(decidedBefore: number, now: number): void {
    this.db.transaction(() => {
      const old = this.db.all<{ id: string }>(
        `SELECT id FROM change_sets
         WHERE status IN ('applied', 'undone') AND decided_at < ? AND texts_removed_at IS NULL`,
        decidedBefore,
      );
      for (const { id } of old) {
        this.db.run('UPDATE changed_files SET before_text = NULL, after_text = NULL WHERE set_id = ?', id);
        this.db.run('UPDATE change_sets SET texts_removed_at = ? WHERE id = ?', now, id);
      }
    });
  }
}
