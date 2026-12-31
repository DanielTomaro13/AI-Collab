import { MACHINE_LIMITS } from '../../../shared/machines.js';
import type { Repository } from '../../db/repo.js';
import type { Clock } from '../../clock.js';
import { macFolder } from './bring-in.js';
import { inTime } from './inside.js';
import { changedOnMac, newStamps, type MacChanges } from './look-at-mac.js';
import type { ProjectRow, ProjectRows } from './rows.js';

/** So old may be what a screen shows about the Mac before somebody looks again. */
const FRESH_MS = 30_000;

/** What has changed on the Mac since the copy went in. Only read, never sent. */
export class OnMac {
  private readonly last = new Map<string, { nr: number; at: number; changes: MacChanges }>();
  private readonly looking = new Set<string>();

  constructor(private readonly deps: { rows: ProjectRows; repo: Repository; clock: Clock; changed(threadId: string): void }) {}

  /** What was found last, for a screen. When that is long ago, somebody looks, and tells when it is something else now. */
  of(row: ProjectRow): MacChanges {
    const known = this.last.get(row.threadId);
    const counts = known?.nr === row.nr;
    const changes: MacChanges = counts ? known.changes : new Map();
    if (!counts || Math.abs(this.deps.clock.now() - known.at) > FRESH_MS) {
      // Also when that finds nothing out, nobody looks again for each question.
      this.set(row.threadId, row.nr, changes);
      void this.lookAgain(row);
    }
    return changes;
  }

  private async lookAgain(row: ProjectRow): Promise<void> {
    const { threadId } = row;
    if (this.looking.has(threadId)) return;
    this.looking.add(threadId);
    try {
      const before = this.shown(threadId);
      await inTime(MACHINE_LIMITS.filesMs, undefined, (signal) => this.look(row, signal));
      if (this.shown(threadId) !== before) this.deps.changed(threadId);
    } catch {
      // The folder is away, or the app ends. The next one who asks begins anew.
    } finally {
      this.looking.delete(threadId);
    }
  }

  private shown(threadId: string): string {
    return [...(this.last.get(threadId)?.changes.keys() ?? [])].join('\n');
  }

  /** Null: nobody can say. */
  async look(row: ProjectRow, signal: AbortSignal): Promise<MacChanges | null> {
    const { rows, repo } = this.deps;
    const project = repo.getProject(row.project);
    if (project?.path !== row.path) return null;
    const mac = await macFolder(rows, row, project, signal);
    const now = rows.get(row.threadId);
    if (mac.problem || now?.nr !== row.nr || now.state !== 'in') return null;
    const base = rows.base(row.threadId);
    rows.restamp(row.threadId, newStamps(base, mac));
    const { changes, isMostGone } = changedOnMac(base, mac);
    // A disk that is not there just now says nothing about the project.
    if (isMostGone) changes.clear();
    this.set(row.threadId, row.nr, changes);
    return changes;
  }

  set(threadId: string, nr: number, changes: MacChanges): void {
    this.last.set(threadId, { nr, at: this.deps.clock.now(), changes });
  }

  forget(threadId: string): void {
    this.last.delete(threadId);
  }
}
