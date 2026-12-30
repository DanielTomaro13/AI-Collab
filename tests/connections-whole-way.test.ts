import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir, removeTempDirs, writeFakeCli } from './adapters-harness.js';
import { bootConnected, type ConnectedEngine } from './connected-engine.js';
import { closeAll } from './engine-harness.js';
import type { ConnectionsOverview } from '../src/shared/connections.js';

/** The whole way from a question to a service, with an agent that runs as a program of its own. */

const FREE = { search: 'free', create_page: 'ask' } as const;
/** Calls the tools that stand in the question, one after the other, and answers with what came back. */
const PROGRAM = `(async () => {
  const at = argv.indexOf('--mcp-config');
  const server = at < 0 ? null : JSON.parse(argv[at + 1]).mcpServers.collab;
  const ask = async (method, params) => {
    const headers = { Authorization: 'Bearer ' + process.env.AI_COLLAB_GATEWAY_KEY, 'Content-Type': 'application/json' };
    const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const text = await res.text();
    return JSON.parse(text.split('\\n').findLast((line) => line.startsWith('data: '))?.slice(6) ?? text).result;
  };
  const known = server ? (await ask('tools/list')).tools.map(({ name }) => name) : [];
  const said = [];
  for (const [, name, args] of run.stdin.matchAll(/\\[\\[tool (\\S+) (\\{.*?\\})\\]\\]/g)) {
    said.push(known.includes(name) ? (await ask('tools/call', { name, arguments: JSON.parse(args) })).content[0].text : 'No such tool.');
  }
  const result = said.join(' ') || 'Nothing to do.';
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: result }] } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }));
})();`;

let bin: string;
let services: { close: () => Promise<unknown> }[] = [];
beforeEach(() => {
  const dir = makeTempDir();
  bin = path.join(dir, 'claude.cjs');
  writeFakeCli('claude', bin, path.join(dir, 'runs.ndjson'), PROGRAM);
});
afterEach(async () => {
  await closeAll();
  await Promise.all(services.splice(0).map((service) => service.close()));
  removeTempDirs();
});

async function boot(root?: string): Promise<ConnectedEngine> {
  const t = await bootConnected({ root, env: { CLAUDE_TRANSPORT: 'cli', CLAUDE_BIN: bin, SANDBOX_MODE: 'off' } });
  services.push(t.service);
  return t;
}
const canUse = (t: ConnectedEngine) => t.server.adapters.getCapabilities('claude').connections;

describe('an agent whose program was never looked at', () => {
  it('has the tools in its first answer, and goes on after a yes', async () => {
    const t = await boot();
    const thread = t.threadWith(t.connect({ rules: FREE }));
    expect(canUse(t)).toBe('too_old');
    const run = await t.start(thread, 'parallel', {
      selectedAgents: ['claude'],
      content: 'Look [[tool notes_search {"query":"offsite"}]] then [[tool notes_create_page {"title":"Plan"}]]',
    });
    expect(t.yes(await t.question(thread))).toBe('taken');
    expect(await t.finish(run.id)).toMatchObject({ status: 'completed' });
    expect(t.service.calls.map(({ tool, args }) => [tool, args])).toEqual([['search', { query: 'offsite' }], ['create_page', { title: 'Plan' }]]);
    expect(t.messages(run.id, 'reply')[0]!.content).toMatch(/\[Notes, Search, .*\[Notes, Create page, /s);
    expect(t.events(run.id, 'run.notice')).toEqual([]);
  });

  it('is not said to be too old where the owner looks at the connections', async () => {
    const t = await boot();
    const agentsNow = async () => (await t.api<ConnectionsOverview>('/api/connections')).body.agents;
    // Without a connection nobody has to know, so no program is started for it.
    expect((await agentsNow()).claude).toBe('too_old');
    t.connect();
    expect((await agentsNow()).claude).toBe('yes');
  });

  it('is looked at when the app starts, once there is a connection', async () => {
    const root = fs.realpathSync(makeTempDir());
    const before = await boot(root);
    expect(canUse(before)).toBe('too_old');
    before.connect();
    await before.close();
    expect(canUse(await boot(root))).toBe('yes');
  });
});
