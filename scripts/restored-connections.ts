import type { AppConfig } from '../src/server/config.js';
import { keysOf } from '../src/server/connections/keys.js';
import { ConnectionStore, isOpen } from '../src/server/connections/store.js';
import type { ConnectionRecord } from '../src/server/connections/types.js';
import type { DbClient } from '../src/server/db/client.js';
import { KNOWN_SERVICES } from '../src/shared/known-services.js';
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

/** Of what the owner has switched off, forbidden or removed since, nothing is back. What they corrected stays so. */
function keepAsNow(backup: DbClient, store: ConnectionStore, { id, agents, tools }: ConnectionRecord, now?: ConnectionRecord): void {
  const known = new Map(now?.tools.map((tool) => [tool.name, tool]));
  const lowered = tools.flatMap(({ name }) => {
    const tool = known.get(name);
    const rule = tool && isOpen(tool) ? tool.rule : 'off';
    return rule === 'free' ? [] : [[name, rule] as const];
  });
  store.lower(id, {
    ...(now?.isOn ? {} : { isOn: false as const }),
    withoutAgents: agents.filter((agent) => now && !now.agents.includes(agent)),
    tools: now ? Object.fromEntries(lowered) : {},
  });
  const corrected = store.get(id)!.tools.map((tool) => ({ ...tool, looks: known.get(tool.name)?.looks ?? tool.looks }));
  backup.run('UPDATE connections SET tools_json = ? WHERE id = ?', JSON.stringify(corrected), id);
}

/**
 * A copy never gives agents more than they have now. Nobody knows what became of the steps that were under way in it,
 * and in each conversation the owner switches a connection on again. `connectionsNow` is null when what there is now
 * cannot be told. Returns what the owner has to know.
 */
export function keepConnectionsLow(backup: DbClient, config: AppConfig, connectionsNow: readonly ConnectionRecord[] | null, now: number): string[] {
  const later = (connectionsNow ?? []).filter(({ problem }) => problem?.kind !== 'not_finished');
  const isThere = Boolean(backup.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connections'"));
  if (!isThere) return missing(later);
  const store = new ConnectionStore(backup);
  backup.run(`UPDATE tool_calls SET state = 'running' WHERE looks = 0 AND state IN ('waiting', 'allowed')`);
  store.recover(now);
  const wereOnSomewhere = backup.run('UPDATE threads SET connections_json = NULL WHERE connections_json IS NOT NULL').changes > 0;
  const signInAgain: string[] = [];
  for (const connection of store.list()) {
    if (connectionsNow) keepAsNow(backup, store, connection, connectionsNow.find(({ id }) => id === connection.id));
    if (!needsKeys(connection) || hasKeys(config, connection.id)) continue;
    store.setProblem(connection.id, 'sign_in');
    signInAgain.push(connection.name);
  }
  const known = new Set(store.list().map(({ id }) => id));
  const wereOn = connectionsNow === null && store.usable().length > 0;
  return [
    ...(signInAgain.length > 0 ? [`The sign-ins of your connections are not in a backup. ${joinNames(signInAgain)} ${signInAgain.length === 1 ? 'needs' : 'need'} yours again: npm run connections\n`] : []),
    ...(wereOn ? ['Your connections are as they were when this backup was made. Look through them: npm run connections\n'] : []),
    ...(wereOnSomewhere ? ['Connections are off in all conversations, so switch them on again where you need them.\n'] : []),
    ...missing(later.filter(({ id }) => !known.has(id))),
  ];
}

const missing = (later: readonly ConnectionRecord[]): string[] =>
  later.length > 0 ? [`Not in this backup, because you connected them later: ${joinNames(later.map(({ name }) => name))}. Connect them again: npm run connections\n`] : [];
