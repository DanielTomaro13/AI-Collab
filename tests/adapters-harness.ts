import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderCircuitRecord } from '../src/server/db/repo.js';
import { ensureIsolatedCodexHome } from '../src/server/adapters/codex.js';
import type { CircuitStateStore } from '../src/server/adapters/circuit-breaker.js';
import { AdapterRegistry, type AdapterRegistryOptions } from '../src/server/adapters/registry.js';
import { loadConfig } from '../src/server/config.js';
import type { Logger } from '../src/server/logger.js';
import { isBuiltIn, type AdapterEvent, type AdapterTurnRequest, type BuiltInId, type ProviderId } from '../src/shared/types.js';

/** Runs the real adapters with small scripts in place of the CLIs. */

const tempDirs: string[] = [];

export function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-adapters-')));
  tempDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
}

/** Only the four are programs. */
function programOf(id: ProviderId): BuiltInId {
  if (!isBuiltIn(id)) throw new Error(`${id} is no program.`);
  return id;
}

/** What each CLI prints for a complete answer, in its documented format. */
export function answerLines(provider: ProviderId, text: string): unknown[] {
  switch (programOf(provider)) {
    case 'claude':
      return [
        { type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' },
        { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
        { type: 'result', subtype: 'success', is_error: false, result: text },
      ];
    case 'antigravity':
      return [
        { type: 'init', model: 'gemini-4-hydrogen-low' },
        { type: 'step_update', step: { kind: 'text', text } },
        { type: 'result', status: 'ok', result: text },
      ];
    case 'grok':
      return [
        { type: 'text', data: text },
        { type: 'end', stopReason: 'end_turn' },
      ];
    case 'codex':
      return [
        { type: 'thread.started', thread_id: 'thread' },
        { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text, phase: 'final_answer' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ];
  }
}

export const prints = (lines: unknown[]): string =>
  `process.stdout.write(${JSON.stringify(lines.map((l) => `${typeof l === 'string' ? l : JSON.stringify(l)}\n`).join(''))});`;

/** Side questions that a health check asks before or besides the turn. */
const SIDE_COMMANDS: Record<BuiltInId, string> = {
  claude: `if (argv[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }`,
  antigravity: `if (argv[0] === 'login') { console.log('Signed in'); process.exit(0); }`,
  grok: `if (argv[0] === 'models') { console.log('You are logged in with grok.com.'); process.exit(0); }`,
  codex: `if (argv[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }`,
};
const VERSIONS: Record<BuiltInId, string> = {
  claude: '2.1.300 (Claude Code)',
  antigravity: '1.6.4',
  grok: 'grok 1.0.116',
  codex: 'codex-cli 0.180.0',
};

export interface FakeRun {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  systemPrompt?: string;
}

/** Puts a script at `bin` that notes how it was started in `log` and then does what `body` says. */
export function writeFakeCli(
  provider: ProviderId,
  bin: string,
  log: string,
  body: string,
  opts: { side?: string; version?: string } = {},
): void {
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log(${JSON.stringify(opts.version ?? VERSIONS[programOf(provider)])}); process.exit(0); }
${opts.side ?? SIDE_COMMANDS[programOf(provider)]}
const promptFile = argv[argv.indexOf('--system-prompt-file') + 1];
const run = {
  argv, cwd: process.cwd(), env: process.env, stdin: fs.readFileSync(0, 'utf8'),
  ...(argv.includes('--system-prompt-file') ? { systemPrompt: fs.readFileSync(promptFile, 'utf8') } : {}),
};
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(run) + '\\n');
${body}
`,
    { mode: 0o755 },
  );
}

export function setupCli(
  provider: ProviderId,
  body: string,
  opts: { env?: Record<string, string>; side?: string; version?: string; registry?: Partial<AdapterRegistryOptions> } = {},
) {
  const root = makeTempDir();
  const bin = path.join(root, `${provider}.cjs`);
  const log = path.join(root, 'runs.ndjson');
  writeFakeCli(provider, bin, log, body, opts);
  const config = loadConfig(
    {
      AI_COLLAB_DATA_DIR: path.join(root, 'data'),
      AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
      AI_COLLAB_DEFAULT_TRANSPORT: 'cli',
      SANDBOX_MODE: 'off',
      WALL_TIMEOUT_MS: '10000',
      STALL_TIMEOUT_MS: '10000',
      [`${provider.toUpperCase()}_BIN`]: bin,
      ...opts.env,
    },
    { envFilePath: null, baseEnv: {} },
  );
  if (provider === 'codex') {
    const home = ensureIsolatedCodexHome(config.paths.codexHomeDir);
    fs.writeFileSync(path.join(home, 'auth.json'), '{}', { mode: 0o600 });
  }
  const rows = new Map<ProviderId, ProviderCircuitRecord>();
  const store: CircuitStateStore = {
    getCircuitState: (id) => rows.get(id),
    upsertCircuitState: (record) => {
      const row = { updatedAt: Date.now(), ...record } as ProviderCircuitRecord;
      rows.set(record.provider, row);
      return row;
    },
  };
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const record = (event: string, fields: Record<string, unknown> = {}) => void logs.push({ event, fields });
  const logger = { debug: record, info: record, warn: record, error: record } as unknown as Logger;
  const registry = new AdapterRegistry({ config, circuitStore: store, logger, ...opts.registry });

  const stream = (req: Partial<AdapterTurnRequest> = {}) =>
    registry.streamTurn({
      request: {
        runId: 'run',
        threadId: 'thread',
        provider,
        systemPrompt: 'Answer briefly.',
        prompt: 'hello',
        quality: 'fast',
        signal: new AbortController().signal,
        ...req,
      },
    });
  const turn = async (req: Partial<AdapterTurnRequest> = {}): Promise<AdapterEvent[]> => {
    const events: AdapterEvent[] = [];
    for await (const ev of stream(req)) events.push(ev);
    return events;
  };
  const runs = (): FakeRun[] =>
    fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as FakeRun)
      : [];
  return { root, config, registry, rows, logs, turn, stream, runs };
}

type EventOf<T extends AdapterEvent['type']> = Extract<AdapterEvent, { type: T }>;
export const only = <T extends AdapterEvent['type']>(events: AdapterEvent[], type: T): Array<EventOf<T>> =>
  events.filter((e): e is EventOf<T> => e.type === type);
export const answerOf = (events: AdapterEvent[]): string | undefined => only(events, 'done')[0]?.fullText;
export const thoughtsOf = (events: AdapterEvent[]): string =>
  only(events, 'thinking_delta').map((e) => e.text).join('');

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // In a container nobody may collect a helper that has ended; it is still listed, as a zombie.
  try {
    return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

export async function hasEnded(pid: number, withinMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
  return !isAlive(pid);
}
