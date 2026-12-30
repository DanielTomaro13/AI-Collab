import { randomUUID } from 'node:crypto';
import { TOOL_LIMITS } from '../../shared/connections.js';
import { AppError, ERROR_CODES } from '../../shared/errors.js';
import type { ProviderId } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { addressToShow } from './address.js';
import { keysOf } from './keys.js';
import { removeProgram } from './program.js';
import { ConnectionStore, toolKey } from './store.js';
import { freeSlug } from './tools.js';
import type { ConnectionRecord, ConnectionTool, NewConnection, ToolChange } from './types.js';

/** `changed_meanwhile`: what the owner saw is not what is stored any more. Nothing was saved, and the page shows it again. */
export type SaveResult = 'saved' | 'changed_meanwhile';

/**
 * Everything that gives agents more than they have. Only the page on the Mac may import this, and the two routes that
 * check a proof of the owner. `tests/connections-store.test.ts` reads the imports.
 */
export class Widen {
  private readonly store: ConnectionStore;

  constructor(
    private readonly db: DbClient,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new ConnectionStore(db);
  }

  /** Off and not finished until `turnOn`. `slug` is a wish: the next free one is taken. */
  add({ slug, name, service, kind, target, fromPlugin }: NewConnection): ConnectionRecord {
    if ('url' in target && !addressToShow(target.url).isWhole) throw new Error('The full address belongs into the file with the keys.');
    return this.db.transaction(() => {
      const others = this.store.list();
      if (others.length >= TOOL_LIMITS.connections) {
        throw new AppError({
          code: ERROR_CODES.VALIDATION_ERROR,
          message: `You can have ${TOOL_LIMITS.connections} connections. Remove one you do not need any more.`,
          status: 422,
        });
      }
      const id = randomUUID();
      this.db.run(
        `INSERT INTO connections (id, slug, name, service, kind, target_json, problem_json, from_plugin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        freeSlug(slug, others.map((other) => other.slug)),
        name,
        service,
        kind,
        JSON.stringify(target),
        JSON.stringify({ kind: 'not_finished', at: this.now() }),
        fromPlugin,
        this.now(),
        this.now(),
      );
      return this.store.get(id)!;
    });
  }

  /**
   * Saves only what the owner changed, and only for the copy of each tool that was shown. A decision about a new or
   * changed tool ends its news. One that is gone is taken off the list. `basedOn` is the `updatedAt` of what was shown.
   */
  saveTools(id: string, changes: readonly ToolChange[], basedOn: number): SaveResult {
    return this.change(id, basedOn, ({ tools }) => {
      const asked = new Map(changes.map((change) => [change.name, change]));
      if (changes.some(({ name, digest }) => tools.find((tool) => tool.name === name)?.digest !== digest)) return null;
      const next = tools.flatMap((tool): ConnectionTool[] => {
        const change = asked.get(tool.name);
        if (!change) return [tool];
        if (tool.news === 'gone') return [];
        const { news: _news, before: _before, ...seen } = tool;
        return [{ ...seen, rule: tool.unusable ? 'off' : (change.rule ?? tool.rule), looks: change.looks ?? tool.looks }];
      });
      return { column: 'tools_json', value: next };
    });
  }

  /** The most each agent may use. */
  setAgents(id: string, agents: readonly ProviderId[], basedOn: number): SaveResult {
    return this.change(id, basedOn, () => ({ column: 'agents_json', value: [...new Set(agents)] }));
  }

  private change(
    id: string,
    basedOn: number,
    make: (connection: ConnectionRecord) => { column: 'tools_json' | 'agents_json'; value: unknown } | null,
  ): SaveResult {
    return this.db.transaction(() => {
      const connection = this.store.get(id);
      const change = connection?.updatedAt === basedOn ? make(connection) : null;
      if (!change) return 'changed_meanwhile';
      this.db.run(
        `UPDATE connections SET ${change.column} = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(change.value),
        this.later(basedOn),
        id,
      );
      this.store.endWhatIsClosed(id);
      return 'saved';
    });
  }

  private later(than: number): number {
    return Math.max(this.now(), than + 1);
  }

  /** The owner has been through all the steps, or switches it on again. It stays off in every conversation. */
  turnOn(id: string): void {
    this.db.run(
      `UPDATE connections SET is_on = 1, updated_at = MAX(?, updated_at + 1),
         problem_json = CASE json_extract(problem_json, '$.kind') WHEN 'not_finished' THEN NULL ELSE problem_json END
       WHERE id = ?`,
      this.now(),
      id,
    );
  }

  /** What was done in it stays on record. `removeConnection` also deletes its keys. */
  remove(id: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM connections WHERE id = ?', id);
      const threads = this.db.all<{ id: string }>('SELECT id FROM threads WHERE connections_json IS NOT NULL');
      for (const thread of threads) if (Object.hasOwn(this.store.onIn(thread.id), id)) this.store.switchOff(thread.id, id);
      this.store.endWhatIsClosed(id);
    });
  }

  /** False when it cannot be used at all now, or the conversation is not there. */
  switchOn(threadId: string, id: string): boolean {
    return this.db.transaction(() => {
      if (!this.store.usable().some((connection) => connection.id === id)) return false;
      const on = { [id]: [], ...this.store.onIn(threadId) };
      return Number(this.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify(on), threadId).changes) > 0;
    });
  }

  /**
   * The owner says yes to exactly this step. `on` names the device. The three places are asked again here, in the same
   * transaction: a yes that comes late never switches anything on again.
   */
  allow(callId: string, digest: string, answer: 'once' | 'always', on: string): 'taken' | 'already' | 'over' | 'other' {
    return this.db.transaction(() => {
      const call = this.store.call(callId);
      if (!call) return 'over';
      if (call.digest !== digest) return 'other';
      if (call.state !== 'waiting') return ['refused', 'stopped'].includes(call.state) && call.decidedBy !== 'owner' ? 'over' : 'already';
      if (call.untilAt !== null && this.now() >= call.untilAt) return 'over';
      if (this.store.objection(call)) return 'over';
      this.store.move(callId, ['waiting'], 'allowed', { decidedBy: 'owner', decidedOn: on, decidedAt: this.now() });
      if (answer === 'always') this.always(call.threadId, call.connectionId, call.tool);
      return 'taken';
    });
  }

  private always(threadId: string, connectionId: string, name: string): void {
    const tool = this.store.get(connectionId)!.tools.find((known) => known.name === name)!;
    const on = this.store.onIn(threadId);
    const always = [...new Set([...on[connectionId]!, toolKey(tool)])];
    this.db.run('UPDATE threads SET connections_json = ? WHERE id = ?', JSON.stringify({ ...on, [connectionId]: always }), threadId);
  }
}

/** Takes a connection away with its keys and its program. A sign-in that is still open writes no new keys after this. */
export async function removeConnection(
  connection: Pick<ConnectionRecord, 'id' | 'kind'>,
  { config, db }: { config: Pick<AppConfig, 'dataDir' | 'sandboxDir'>; db: DbClient },
): Promise<void> {
  const keys = keysOf(config.dataDir);
  await keys.alone(connection.id, async () => {
    keys.remove(connection.id);
    new Widen(db).remove(connection.id);
  });
  if (connection.kind === 'program') await removeProgram(connection.id, { config, db });
}
