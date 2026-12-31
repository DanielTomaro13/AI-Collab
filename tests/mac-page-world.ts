import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { callDigest } from '../src/server/connections/digest.js';
import { openMacPage, type MacPage, type MacPageDeps } from '../src/server/connections/mac-page.js';
import { ConnectionStore } from '../src/server/connections/store.js';
import type { ConnectionRecord, JsonObject, NewCall } from '../src/server/connections/types.js';
import { DbClient } from '../src/server/db/client.js';

/** The page on the Mac with data of its own. The tests in a real browser use it as well, so nothing here loads jsdom. */
export interface MacWorld {
  dir: string;
  config: AppConfig;
  db: DbClient;
  store: ConnectionStore;
  page: MacPage;
  close(): Promise<void>;
}

/** `workspacesDir`: for the tests that bring a place of their own. Never the one of this computer. */
export async function startMac({ workspacesDir, ...o }: Partial<MacPageDeps> & { workspacesDir?: string } = {}): Promise<MacWorld> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-mac-page-')));
  const config = loadConfig(
    {
      AI_COLLAB_DATA_DIR: path.join(dir, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox'),
      AI_COLLAB_WORKSPACES_DIR: workspacesDir ?? path.join(dir, 'workspaces'),
    },
    { envFilePath: null, baseEnv: {} },
  );
  const db = new DbClient(config.paths.dbPath);
  // The real one may run on this computer.
  const page = await openMacPage({ config, db, port: 0, isAppRunning: async () => false, ...o });
  return {
    dir,
    config,
    db,
    store: new ConnectionStore(db),
    page,
    async close() {
      await page.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let counted = 0;
/** A step of an agent in the conversation `t` that waits for a yes. */
export function askFor(mac: MacWorld, connection: ConnectionRecord, args: JsonObject = { title: 'Offsite' }, over: Partial<NewCall> = {}): NewCall {
  mac.db.run(`INSERT OR IGNORE INTO threads (id, title, created_at, updated_at, connections_json) VALUES ('t', 'Trip to Rome', 1, 1, ?)`, JSON.stringify({ [connection.id]: [] }));
  const tool = connection.tools.find(({ name }) => name === (over.tool ?? 'create-page'))!;
  const call: NewCall = {
    id: `call-${(counted += 1)}`, threadId: 't', runId: 'r', messageId: 'm', agentId: 'claude', connectionId: connection.id, connectionName: connection.name,
    tool: tool.name, title: tool.title, looks: tool.looks, argsJson: JSON.stringify(args), digest: callDigest(connection.id, tool, args), state: 'waiting',
    askedAt: Date.now() + counted, untilAt: Date.now() + 600_000, ...over,
  };
  mac.store.insertCall(call);
  return call;
}
