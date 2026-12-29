import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { AntigravityCliAdapter } from '../src/server/adapters/antigravity.js';
import { ClaudeCliAdapter } from '../src/server/adapters/claude.js';
import { CodexCliAdapter } from '../src/server/adapters/codex.js';
import { GrokCliAdapter } from '../src/server/adapters/grok.js';
import { loadConfig } from '../src/server/config.js';
import type { TurnAccess } from '../src/shared/access.js';

/**
 * Agents suggest changes in the text of their answer. So a program that answers with changes on is
 * started in exactly the same way as one that only reads: with the same arguments, variables and rules.
 */

const ADAPTERS = { claude: ClaudeCliAdapter, grok: GrokCliAdapter, antigravity: AntigravityCliAdapter, codex: CodexCliAdapter };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** The texts of all files in a folder, such as the rules that are written for a program. */
const filesIn = (folder: string): Array<[string, string]> =>
  (fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]) : [])
    .filter((name) => fs.statSync(path.join(folder, name)).isFile())
    .sort()
    .map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);

/** How the program of an agent is started for each of these turns, with the rules that it finds. */
async function starts(agent: keyof typeof ADAPTERS, turns: Array<(project: string) => TurnAccess>): Promise<string[]> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-rights-')));
  roots.push(root);
  const project = path.join(root, 'copies', 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'cart.js'), 'x\n');
  const seen = path.join(root, 'seen.json');
  const bin = path.join(root, `${agent}.cjs`);
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.6.4'); process.exit(0); }
const { argv, env } = process;
require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: argv.slice(2), env, cwd: process.cwd() }));
process.stdin.resume(); process.stdin.on('end', () => process.exit(0));
`,
    { mode: 0o755 },
  );
  const config = loadConfig(
    {
      AI_COLLAB_DATA_DIR: path.join(root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'), SANDBOX_MODE: 'off',
      WALL_TIMEOUT_MS: '10000', STALL_TIMEOUT_MS: '10000', [`${agent.toUpperCase()}_BIN`]: bin,
    },
    { envFilePath: null, baseEnv: {} },
  );
  const { codexHomeDir } = config.paths;
  fs.mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), '{"tokens":{}}');
  const adapter = new ADAPTERS[agent](config);
  const found: string[] = [];
  for (const accessTo of turns) {
    const events = adapter.streamTurn({
      runId: 'run', threadId: 'thread', provider: agent, systemPrompt: 'Answer briefly.', prompt: 'hello', quality: 'fast',
      signal: new AbortController().signal, access: accessTo(project),
    });
    for await (const _ of events);
    // Each turn of Claude has a file with a name of its own for the system prompt.
    const start = fs.readFileSync(seen, 'utf8').replace(/claude-system-prompt-[\w-]+/, 'claude-system-prompt');
    found.push(`${start}\n${JSON.stringify(filesIn(path.join(root, 'data')))}`);
    fs.rmSync(seen);
  }
  return found;
}

it.each(['claude', 'grok', 'antigravity'] as const)('%s gets the same rights with changes on as for reading', async (agent) => {
  const [reads, changes, chats] = await starts(agent, [
    (projectDir) => ({ web: true, projectDir, changes: false }),
    (projectDir) => ({ web: true, projectDir, changes: true }),
    () => ({ web: false, projectDir: null, changes: false }),
  ]);
  expect(changes).toBe(reads);
  expect(chats!.split('\n')[0]).not.toBe(reads!.split('\n')[0]);
});

it('codex gets the same rights with changes on as without a folder', async () => {
  const [chats, changes] = await starts('codex', [
    () => ({ web: true, projectDir: null, changes: false }),
    () => ({ web: true, projectDir: null, changes: true, text: true }),
  ]);
  expect(changes).toBe(chats);
});
