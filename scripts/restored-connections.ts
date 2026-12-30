import type { AppConfig } from '../src/server/config.js';
import { keysOf } from '../src/server/connections/keys.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import type { DbClient } from '../src/server/db/client.js';
import type { RunCeiling } from '../src/shared/access.js';
import { KNOWN_SERVICES } from '../src/shared/known-services.js';
import type { ScheduledTask } from '../src/shared/schedules.js';
import { PROVIDER_IDS } from '../src/shared/types.js';
import { joinNames } from '../src/shared/wording.js';

/** Whether it surely does not work without its keys. Of an address that the owner typed only the service can tell. */
function needsKeys({ service, target }: ConnectionRecord): boolean {
  if ('package' in target) return target.variables.length > 0;
  const how = KNOWN_SERVICES.find(({ key }) => key === service)?.how;
  return target.restInKeys === true || how === 'sign_in' || how === 'key';
}

/** Without what cannot be read: a restore does not fail because of a sign-in that the owner can repeat. */
function hasKeys(config: AppConfig, id: string): boolean {
  try {
    return Object.keys(keysOf(config.dataDir).read(id)).length > 0;
  } catch {
    return false;
  }
}

/** What the owner has switched off, forbidden or removed since. */
function takeAwayAgain(store: ConnectionStore, { id, agents }: ConnectionRecord, connectionsNow: readonly ConnectionRecord[]): void {
  const now = connectionsNow.find((one) => one.id === id);
  store.lower(id, {
    ...(now?.isOn ? {} : { isOn: false as const }),
    withoutAgents: agents.filter((agent) => now && !now.agents.includes(agent)),
    tools: Object.fromEntries((now?.tools ?? []).flatMap(({ name, rule }) => (rule === 'free' ? [] : [[name, rule]]))),
  });
}

/**
 * A copy never gives agents more than they have now. Nobody knows what became of the steps that were under way in it,
 * and an "always" has to be given anew. `connectionsNow` is null when that cannot be told. Returns what the owner has
 * to know.
 */
export function keepConnectionsLow(backup: DbClient, config: AppConfig, connectionsNow: readonly ConnectionRecord[] | null, now: number): string[] {
  const store = new ConnectionStore(backup);
  backup.run(`UPDATE tool_calls SET state = 'running' WHERE looks = 0 AND state IN ('waiting', 'allowed')`);
  store.recover(now);
  const signInAgain: string[] = [];
  for (const connection of store.list()) {
    store.forgetAlways(connection.id, connection.tools, []);
    if (connectionsNow) takeAwayAgain(store, connection, connectionsNow);
    if (!needsKeys(connection) || hasKeys(config, connection.id)) continue;
    store.setProblem(connection.id, 'sign_in');
    signInAgain.push(connection.name);
  }
  const wereOn = connectionsNow === null && store.usable().length > 0;
  return [
    ...(signInAgain.length > 0 ? [`The sign-ins of your connections are not in a backup. ${joinNames(signInAgain)} ${signInAgain.length === 1 ? 'needs' : 'need'} yours again: npm run connections\n`] : []),
    ...(wereOn ? ['Connections are on again as they were when this backup was made. Look through them: npm run connections\n'] : []),
  ];
}

/** What the database says about a scheduled task that is on. */
export interface TaskRow {
  id: string;
  task_json: string;
  ceiling_json: string | null;
}

/** Whether a task with connections could do more in the copy than what the owner agrees to now. */
export function mayDoMore(copy: TaskRow, now: TaskRow): boolean {
  const read = ({ task_json: task, ceiling_json: ceiling }: TaskRow) => ({
    task: JSON.parse(task) as ScheduledTask,
    ceiling: JSON.parse(ceiling ?? '{}') as RunCeiling,
  });
  const [then, today] = [read(copy), read(now)];
  if (!then.task.connections) return false;
  const isSameFolder = then.task.projectId === today.task.projectId;
  return PROVIDER_IDS.some((agent) => {
    const { web, files, tools = [] } = then.ceiling[agent] ?? {};
    const most = today.ceiling[agent];
    return (web && !most?.web) || (files && !(most?.files && isSameFolder)) || tools.some((tool) => !most?.tools?.includes(tool));
  });
}
