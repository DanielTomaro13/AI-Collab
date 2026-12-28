import { NO_COPY } from '../src/server/changes/none.js';
import type { FileChanges } from '../src/server/changes/service.js';
import { ChangeStore, type StoredFile } from '../src/server/changes/store.js';
import type { ChangeResult, ChangeRun, CopyProblem } from '../src/server/changes/types.js';
import type { DbClient } from '../src/server/db/client.js';

type Check = Parameters<ChangeRun['recordCheck']>[0];

/** The service of the running app, which remembers what the engine asked it for and can be held up. */
export function watchChanges(service: FileChanges, db: DbClient) {
  const store = new ChangeStore(db);
  const openRun = service.openRun.bind(service);
  const watched = {
    /** What happened, in order. */
    log: [] as string[],
    checks: [] as Check[],
    openCopies: 0,
    /** The next copies cannot be made. */
    problem: null as CopyProblem | null,
    /** Awaited before a copy is made, and before changes are placed. */
    beforeOpen: (() => {}) as () => Promise<void> | void,
    beforeCommit: (() => {}) as () => Promise<void> | void,
    /** The files that wait in a conversation, by path. */
    waiting(threadId: string): Map<string, StoredFile> {
      const set = store.openSet(threadId);
      return new Map(set ? store.files(set.id).map((file) => [file.path, file]) : []);
    },
    textOf: (threadId: string, file: string): string | null | undefined => watched.waiting(threadId).get(file)?.after,
  };

  service.openRun = async (o) => {
    watched.log.push('open');
    await watched.beforeOpen();
    if (watched.problem) return { ...NO_COPY, problem: watched.problem };
    const run = await openRun(o);
    if (run.dir) watched.openCopies += 1;
    watch(run);
    return run;
  };

  function watch(run: ChangeRun): void {
    const recordCheck = run.recordCheck.bind(run);
    const startTurn = run.startTurn.bind(run);
    const close = run.close.bind(run);
    run.recordCheck = (check) => {
      watched.checks.push(check);
      recordCheck(check);
    };
    run.startTurn = (o) => {
      const turn = startTurn(o);
      const commit = turn.commit.bind(turn);
      turn.commit = async (): Promise<ChangeResult> => {
        await watched.beforeCommit();
        const result = await commit();
        if (result.changed.length > 0) watched.log.push(`commit ${o.agent}`);
        return result;
      };
      return turn;
    };
    let closed: Promise<void> | null = null;
    run.close = () =>
      (closed ??= close().then(() => {
        watched.openCopies -= 1;
        watched.log.push('close');
      }));
  }
  return watched;
}
