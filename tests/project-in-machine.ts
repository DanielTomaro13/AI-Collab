import type { ChangeResult } from '../src/server/changes/types.js';
import { MachineEnded } from '../src/server/machines/ended.js';
import type { MachinesDeps } from '../src/server/machines/index.js';
import type { CreateProject, Project, ProjectDeps, ToldProject } from '../src/server/machines/project/types.js';
import { projectMissingWords, type ProjectChoice, type ProjectHere } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';

/**
 * Stands where the copy of a project is made and looked at. It keeps in memory who chose what, puts in one file, and writes down
 * what was asked of it. The workspace around it is real.
 */

interface Row {
  choice: ProjectChoice;
  state: ProjectHere['state'];
  /** Of the machine that it went into. */
  madeAt: number | null;
}
type Begins = Parameters<Project['begin']>[0];
type Ends = Parameters<Project['end']>[0];

export const FOUND: ChangeResult = {
  changed: ['src/a.ts'], failed: [], problem: null, activity: [{ kind: 'change_file', detail: 'src/a.ts', outcome: 'used' }],
};
const NOTHING = { inBase: [], others: 0 };

export function projectStandIn() {
  const rows = new Map<string, Row>();
  const s = {
    /** Everything that was asked of it, in this order. */
    asked: [] as string[],
    begun: [] as Begins[],
    ended: [] as Ends[],
    /** What the owner is told of the project before an answer. */
    notes: [] as string[],
    /** Awaited in the middle of putting it in. */
    during: null as ((o: Begins) => Promise<void> | void) | null,
    /** Awaited when it is in there, and nothing else is yet. */
    after: null as (() => Promise<void> | void) | null,
    /** Awaited while it looks what has changed, after an answer or in between. */
    looks: null as (() => Promise<void> | void) | null,
    /** Who may not read files. */
    withoutFiles: [] as ProviderId[],
    /** Conversations in which nothing may be applied now, each as often as it was asked for. */
    held: [] as string[],
    deps: null as ProjectDeps | null,
  };
  const of = (threadId: string): ProjectHere | null => {
    const row = rows.get(threadId);
    const machine = s.deps!.store.ofThread(threadId);
    if (!row || (row.state === 'out' && !machine?.ref)) return null;
    const isLost = row.state === 'in' && machine?.madeAt !== row.madeAt;
    return { project: row.choice.project, name: 'shop', state: isLost ? 'lost' : row.state, suggests: row.choice.suggests, isUnseen: false, keptBytes: 0 };
  };
  const create: CreateProject = (deps) => {
    s.deps = deps;
    return {
      offer: async ({ project }) => {
        s.asked.push('offer');
        return { project, name: 'shop', files: 1, bytes: 3, media: { files: 0, bytes: 0 }, leftOut: { files: [], counts: {} }, without: [] };
      },
      async choose(threadId, choice) {
        s.asked.push('choose');
        rows.set(threadId, { choice, state: 'wanted', madeAt: null });
      },
      async change(threadId, { suggests, putAgain }) {
        s.asked.push('change');
        const row = rows.get(threadId)!;
        if (suggests !== undefined) row.choice = { ...row.choice, suggests };
        if (putAgain) row.state = 'wanted';
      },
      async takeOut(threadId) {
        s.asked.push('takeOut');
        const row = rows.get(threadId);
        if (row) row.state = 'out';
      },
      of,
      mayWorkThere: (threadId, agent) => of(threadId) === null || !s.withoutFiles.includes(agent),
      async begin(o) {
        s.asked.push('begin');
        s.begun.push(o);
        const row = rows.get(o.threadId);
        const { madeAt } = deps.store.get(o.machineId)!;
        if (!row || row.state === 'out') return null;
        if (row.state === 'in' && row.madeAt !== madeAt) {
          if (o.withoutProject) return null;
          throw new MachineEnded('project', projectMissingWords('shop', 'lost'));
        }
        if (row.state === 'wanted') {
          if (o.withoutProject) return null;
          o.doing('Putting in “shop”');
          await s.during?.(o);
          await o.woken.line.put('shop/a.txt', Buffer.from('one\n'), { signal: o.signal });
          Object.assign(row, { state: 'in', madeAt });
        }
        await s.after?.();
        const told: ToldProject = {
          inside: 'shop', suggests: row.choice.suggests, hasMedia: false, putAt: 1, files: 1, leftOut: { files: [], counts: {} },
          broughtIn: NOTHING, onMac: NOTHING, waiting: NOTHING, notTaken: NOTHING, applied: NOTHING, staysThere: () => null,
        };
        return { here: { name: 'shop', files: 1, notes: [...s.notes] }, told };
      },
      async end(o) {
        s.asked.push('end');
        s.ended.push(o);
        if (!o.hadSteps) return null;
        await s.looks?.();
        return FOUND;
      },
      async lookNow({ woken, signal }) {
        s.asked.push('lookNow');
        await s.looks?.();
        const { text } = await woken.line.read('shop/a.txt');
        signal.throwIfAborted();
        return { isNew: text !== 'one\n' };
      },
      mark: () => null,
      backTo: () => {},
      after: () => ({}),
      keep: () => {},
      fresh: () => void s.asked.push('fresh'),
      gone(threadId) {
        s.asked.push('gone');
        rows.delete(threadId);
      },
      tidy: () => void s.asked.push('tidy'),
    };
  };
  const changes: Pick<NonNullable<MachinesDeps['project']>['changes'], 'hold' | 'assertMayDelete'> = {
    assertMayDelete: () => {},
    hold(threadId) {
      s.held.push(threadId);
      let isOver = false;
      return () => {
        if (!isOver) s.held.splice(s.held.indexOf(threadId), 1);
        isOver = true;
      };
    },
  };
  // It asks for nothing else that the app has.
  const project = { create, changes } as unknown as NonNullable<MachinesDeps['project']>;
  return Object.assign(s, { project, stateOf: (threadId: string) => rows.get(threadId)?.state });
}
