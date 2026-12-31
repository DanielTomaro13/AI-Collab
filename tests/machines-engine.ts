import fs from 'node:fs';
import path from 'node:path';
import { MachineStore } from '../src/server/machines/store.js';
import type { MachineNews, MachineStep } from '../src/shared/machines.js';
import type { ProviderId, ThreadRecord } from '../src/shared/types.js';
import { bootEngine } from './engine-harness.js';

/** The real server with mock agents, and with pretend workspaces that are set up. */

/** In a question it makes a stand-in run this command. */
export const run = (command: string, why = 'Trying it out', wait?: number): string =>
  `[[tool workspace_run ${JSON.stringify({ command, why, ...(wait === undefined ? {} : { wait }) })}]]`;

export type MachineEngine = Awaited<ReturnType<typeof bootMachines>>;

export async function bootMachines({ env, ...opts }: Parameters<typeof bootEngine>[0] & { agents?: never; allowed?: ProviderId[] } = {}) {
  const t = await bootEngine({ ...opts, env: { ...env, AI_COLLAB_PRETEND_WORKSPACES: 'true' } });
  const { repo, config } = t.server;
  const store = new MachineStore(repo.db);
  const home = config.paths.machinesDir;
  const refOf = (threadId: string): string => {
    const ref = store.ofThread(threadId)?.ref;
    if (!ref) throw new Error('This conversation has no workspace.');
    return ref;
  };
  return {
    ...t,
    store,
    home,
    /** A conversation with its workspace on. */
    async withMachine(title = 'Price list', input: Partial<ThreadRecord> = {}): Promise<string> {
      const { id } = t.thread({ title, ...input });
      const res = await t.api(`/api/threads/${id}/machine`, 'PUT', {});
      if (res.status !== 200) throw new Error(JSON.stringify(res.body));
      return id;
    },
    refOf,
    /** A file in the folder in which the AIs work. */
    at: (threadId: string, ...names: string[]): string => path.join(home, refOf(threadId), 'work', ...names),
    /** By what stands on the disk, and not by what the app believes. */
    areOn: (): string[] => fs.readdirSync(home).filter((name) => fs.existsSync(path.join(home, name, 'is-on'))),
    areThere: (): string[] => fs.readdirSync(home).filter((name) => name.startsWith('pretend-')),
    news: (runId: string): MachineNews[] => t.events(runId, 'machine.updated').map(({ payload }) => payload as unknown as MachineNews),
    steps: (threadId: string): MachineStep[] => {
      const machine = store.ofThread(threadId);
      return machine ? store.lastSteps(machine.id, 100).toReversed() : [];
    },
    notices: (runId: string): string[] => t.events(runId, 'run.notice').map(({ payload }) => (payload as { message: string }).message),
    accessOf: (runId: string) => repo.getRun(runId)!.configSnapshot.access as import('../src/shared/access.js').RunAccessSnapshot,
    /** Takes away from an agent, or from all. */
    lower: (o: object) => t.api('/api/machines', 'PATCH', o),
  };
}
