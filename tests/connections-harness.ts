import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callDigest } from '../src/server/connections/digest.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import { Widen } from '../src/server/connections/store-widen.js';
import type { ConnectionRecord, JsonObject, NewCall, RawTool, ToolList } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';
import type { ToolRule } from '../src/shared/connections.js';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/types.js';

/** A database with connections in it, as the page on the Mac leaves them. */

export const SEARCH: RawTool = {
  name: 'search',
  title: 'Search',
  description: 'Finds pages.',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  annotations: { readOnlyHint: true },
};
export const CREATE: RawTool = {
  name: 'create-page',
  title: 'Create page',
  description: 'Writes a page.',
  inputSchema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } } },
};
export const offers = (...tools: RawTool[]): ToolList => ({ tools, unusable: [] });

export interface ConnectOptions {
  name?: string;
  tools?: RawTool[];
  agents?: ProviderId[];
  /** `ask` for all, or for each by its name. */
  rules?: ToolRule | Record<string, ToolRule>;
  url?: string;
  /** A service on this computer. */
  atHome?: true;
  /** One that the app knows. */
  service?: string;
}

/** Goes through the steps of the page on the Mac: add, look at the tools, choose, say who, switch on. */
export function connect(db: DbClient, o: ConnectOptions = {}): ConnectionRecord {
  const store = new ConnectionStore(db);
  const widen = new Widen(db);
  const { name = 'Notes', tools = [SEARCH, CREATE], agents = [...PROVIDER_IDS], rules = 'ask', url = 'https://notes.example.com/mcp', atHome, service = null } = o;
  const { id } = widen.add({ slug: name, name, service, kind: 'web', target: { url, ...(atHome ? { atHome } : {}) }, fromPlugin: null });
  const shown = store.takeNews(id, offers(...tools))!;
  const changes = shown.tools.map((tool) => ({ name: tool.name, digest: tool.digest, rule: typeof rules === 'string' ? rules : (rules[tool.name] ?? 'off') }));
  widen.saveTools(id, changes, shown.updatedAt);
  widen.setAgents(id, agents, store.get(id)!.updatedAt);
  widen.turnOn(id);
  return store.get(id)!;
}

export interface ConnectionsWorld {
  root: string;
  db: DbClient;
  store: ConnectionStore;
  widen: Widen;
  /** The same database as another process sees it. */
  elsewhere: { db: DbClient; store: ConnectionStore; widen: Widen };
  thread(): string;
  /** A step that waits for a yes. */
  ask(connection: ConnectionRecord, threadId: string, over?: Partial<NewCall> & { args?: JsonObject }): NewCall;
  close(): void;
}

export function openWorld(now: () => number = Date.now): ConnectionsWorld {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-connections-')));
  const file = path.join(root, 'data/ai-collab.db');
  const db = new DbClient(file);
  const second = new DbClient(file);
  const store = new ConnectionStore(db);
  let count = 0;
  return {
    root,
    db,
    store,
    widen: new Widen(db, now),
    elsewhere: { db: second, store: new ConnectionStore(second), widen: new Widen(second, now) },
    thread() {
      const id = `thread-${(count += 1)}`;
      db.run('INSERT INTO threads (id, title, created_at, updated_at) VALUES (?, ?, 1, 1)', id, 'A conversation');
      return id;
    },
    ask(connection, threadId, { args = { title: 'Offsite' }, ...over } = {}) {
      const tool = connection.tools.find(({ name }) => name === (over.tool ?? 'create-page'))!;
      const call: NewCall = {
        id: `call-${(count += 1)}`,
        threadId,
        runId: 'run-1',
        messageId: 'message-1',
        agentId: 'claude',
        connectionId: connection.id,
        connectionName: connection.name,
        tool: tool.name,
        title: tool.title,
        looks: tool.looks,
        argsJson: JSON.stringify(args),
        digest: callDigest(connection.id, tool, args),
        state: 'waiting',
        askedAt: count,
        ...over,
      };
      store.insertCall(call);
      return call;
    },
    close() {
      second.close();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
