import fs from 'node:fs';
import path from 'node:path';
import type { ChangeResult } from '../src/server/changes/types.js';
import { MachineEnded } from '../src/server/machines/ended.js';
import type { ProjectDoors } from '../src/server/machines/project/types.js';
import type { Machines, MachineTurnOpen } from '../src/server/machines/types.js';
import { projectMissingWords, type ChangeProject, type ProjectChoice, type ProjectHere, type ProjectOffer } from '../src/shared/machines.js';
import { bootMachines, type MachineEngine } from './machines-engine.js';
import { Phone } from './signed-in-phone.js';

/**
 * The real server with pretend workspaces, and with a stand-in for the projects in them. It keeps who chose what in memory, and
 * what goes in is an empty folder. The workspace itself, who may use it, and everything before that is real.
 */

interface Row {
  choice: ProjectChoice;
  state: ProjectHere['state'];
  /** Of the workspace in which it was last. */
  madeAt?: number | null;
}
type Opened = Parameters<Machines['openTurn']>[0];

export type WithProjects = Awaited<ReturnType<typeof bootWithProjects>>;

export async function bootWithProjects(opts: Parameters<typeof bootMachines>[0] = {}) {
  const t: MachineEngine = await bootMachines(opts);
  const { repo, machines } = t.server;
  const shop = repo.createProject({ name: 'shop', path: t.projectDir });
  const otherDir = path.join(t.root, 'blog');
  fs.mkdirSync(otherDir);
  const blog = repo.createProject({ name: 'blog', path: otherDir });
  const rows = new Map<string, Row>();
  const opened: Opened[] = [];
  const phone = await new Phone(t, 'My phone').setUp();
  const s = {
    /** Everything that ever got through a door, in this order. */
    chosen: [] as [threadId: string, choice: ProjectChoice][],
    changed: [] as [threadId: string, change: ChangeProject][],
    offered: [] as (string | null)[],
    looked: [] as string[],
    /** What the next answers bring back. */
    brings: null as ChangeResult | null,
    offer: {} as Partial<ProjectOffer>,
    /** Choosing fails with this. */
    fails: null as Error | null,
  };

  const nameOf = (id: string): string => (id === blog.id ? 'blog' : 'shop');
  const doors: ProjectDoors = {
    async offer({ threadId, project }) {
      s.offered.push(threadId);
      return {
        project, name: nameOf(project), files: 412, bytes: 8_300_000, media: { files: 38, bytes: 12_000_000 },
        leftOut: { files: [], counts: { secret_name: 3 } }, without: ['antigravity'], ...s.offer,
      };
    },
    async choose(threadId, choice) {
      if (s.fails) throw s.fails;
      s.chosen.push([threadId, choice]);
      rows.set(threadId, { choice, state: 'wanted' });
    },
    async change(threadId, change) {
      s.changed.push([threadId, change]);
      const row = rows.get(threadId)!;
      if (change.suggests !== undefined) row.choice = { ...row.choice, suggests: change.suggests };
      if (change.putAgain) row.state = 'wanted';
    },
    async takeOut(threadId) {
      const row = rows.get(threadId);
      if (row) row.state = 'out';
    },
    async lookNow(threadId) {
      s.looked.push(threadId);
      return { isNew: true };
    },
    of(threadId) {
      const row = rows.get(threadId);
      if (!row) return null;
      const now = t.store.ofThread(threadId);
      if (row.state === 'out' && (!now?.ref || now.madeAt !== row.madeAt)) return null;
      const { project, suggests } = row.choice;
      return { project, name: nameOf(project), state: row.state, suggests, isUnseen: false, keptBytes: 0 };
    },
    mayWorkThere: (threadId, agent) => doors.of(threadId) === null || repo.getAccessLimit(agent).files,
    tellIfNew: () => {},
  };
  // What `index.ts` does once there are projects: it goes in before the answer, and what came back is known when it ends.
  const openTurn = machines.openTurn.bind(machines);
  const patched: Pick<Machines, 'project' | 'openTurn'> = {
    project: doors,
    async openTurn(o) {
      opened.push(o);
      const open = await openTurn(o);
      const row = rows.get(o.threadId);
      // Its folder was taken off the list on the Mac, so what is in there goes.
      if (open && row?.state === 'in' && !repo.getProject(row.choice.project)) {
        fs.rmSync(t.at(o.threadId, nameOf(row.choice.project)), { recursive: true });
        row.state = 'out';
        return open;
      }
      if (!open || !row || o.withoutProject) return open;
      if (row.state === 'lost') {
        await open.close();
        throw new MachineEnded('project', projectMissingWords(nameOf(row.choice.project), 'lost'));
      }
      if (row.state === 'wanted') {
        fs.mkdirSync(t.at(o.threadId, nameOf(row.choice.project)), { recursive: true });
        Object.assign(row, { state: 'in', madeAt: t.store.ofThread(o.threadId)!.madeAt });
      }
      const close: MachineTurnOpen['close'] = async (how) => (await open.close(how), s.brings);
      return { ...open, close };
    },
  };
  Object.assign(machines, patched);

  return {
    ...t,
    s,
    shop,
    blog,
    phone,
    opened,
    stateOf: (threadId: string): string | undefined => rows.get(threadId)?.state,
    setState: (threadId: string, state: Row['state']): void => void (rows.get(threadId)!.state = state),
    isInside: (threadId: string, name = 'shop'): boolean => fs.existsSync(t.at(threadId, name)),
    limit: (agent: Parameters<typeof repo.getAccessLimit>[0], o: Partial<ReturnType<typeof repo.getAccessLimit>>): void =>
      void repo.setAccessLimit(agent, { ...repo.getAccessLimit(agent), ...o }),
    /** A conversation with its workspace on and a project chosen for it, without the way over the routes. */
    async withProject(choice: Partial<ProjectChoice> = {}): Promise<string> {
      const thread = await t.withMachine();
      await doors.choose(thread, { project: shop.id, media: false, suggests: false, ...choice });
      return thread;
    },
  };
}
