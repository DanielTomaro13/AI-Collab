import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRecord, RunMode, RunRecord, ThreadRecord } from '../src/shared/types.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { NO_ENV_FILE } from './no-env-file.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALL_AGENTS = ['claude', 'grok', 'antigravity'];

interface LogEntry {
  level: string;
  msg: string;
  [key: string]: unknown;
}

interface ServerProcess {
  child: ChildProcess;
  baseUrl: string;
  log: LogEntry[];
  stderr: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

let tmpRoot = '';
let running: ServerProcess | null = null;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-entry-'));
});

afterEach(async () => {
  if (running && running.child.exitCode === null && running.child.signalCode === null) {
    running.child.kill('SIGKILL');
    await running.exit;
  }
  running = null;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** Starts `src/server/index.ts` the way `npm start` does: as its own Node process. */
async function startEntrypoint(
  env: Record<string, string> = {},
  nodeArgs: string[] = [],
): Promise<ServerProcess> {
  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--import',
      'tsx',
      ...nodeArgs,
      path.join(REPO_ROOT, 'src/server/index.ts'),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...NO_ENV_FILE,
        PATH: process.env.PATH ?? '',
        HOME: tmpRoot,
        HOST: '127.0.0.1',
        PORT: '0',
        AI_COLLAB_DATA_DIR: path.join(tmpRoot, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(tmpRoot, 'sandbox'),
        AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
        AI_COLLAB_DEV_NO_AUTH: 'true',
        CAFFEINATE_MODE: 'off',
        LOG_LEVEL: 'info',
        MAX_CONCURRENT_CHILDREN: '32',
        MAX_CONCURRENT_PER_PROVIDER: '16',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const log: LogEntry[] = [];
  let stdoutTail = '';
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const port = await new Promise<number>((resolve, reject) => {
    void exit.then(({ code }) => reject(new Error(`Server exited with ${code}: ${stderr}`)));
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (stdoutTail + chunk).split('\n');
      stdoutTail = lines.pop() ?? '';
      for (const line of lines) {
        const entry = JSON.parse(line) as LogEntry;
        log.push(entry);
        if (entry.msg === 'server_listening') resolve(entry.port as number);
      }
    });
  });

  running = { child, baseUrl: `http://127.0.0.1:${port}`, log, stderr: () => stderr, exit };
  return running;
}

async function api<T>(
  reqPath: string,
  method = 'GET',
  body?: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${running!.baseUrl}${reqPath}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

async function createThread(title: string | null = 'Entrypoint Thread'): Promise<string> {
  const res = await api<{ thread: ThreadRecord }>('/api/threads', 'POST', title ? { title } : {});
  return res.body.thread.id;
}

async function startRun(threadId: string, mode: RunMode, selectedAgents = ALL_AGENTS): Promise<string> {
  const res = await api<{ run: RunRecord }>(`/api/threads/${threadId}/runs`, 'POST', {
    content: 'Compare two ways to store small config files.',
    mode,
    routing: 'manual',
    selectedAgents,
  });
  expect(res.status).toBe(202);
  return res.body.run.id;
}

interface Snapshot {
  runs: RunRecord[];
  messages: MessageRecord[];
}

async function pollThread(
  threadId: string,
  what: string,
  predicate: (snapshot: Snapshot) => boolean,
): Promise<Snapshot> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { body } = await api<Snapshot>(`/api/threads/${threadId}`);
    if (predicate(body)) return body;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const isStreaming = (s: Snapshot): boolean =>
  s.messages.some((m) => m.role === 'assistant' && m.status === 'streaming');
const isFinished = (s: Snapshot): boolean => s.runs.every((r) => r.finishedAt !== null);

function expectAliveAndQuiet(): void {
  const { child, log, stderr } = running!;
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
  expect(stderr()).toBe('');
  expect(log.filter((e) => e.level === 'error' || e.level === 'warn')).toEqual([]);
}

describe('server process stays up when working threads are deleted', () => {
  it('is still running after the deleted run would have ended', async () => {
    const { child } = await startEntrypoint();
    const doomed = await createThread();
    await startRun(doomed, 'parallel', ['claude']);
    expect((await api(`/api/threads/${doomed}`, 'DELETE')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(child.exitCode).toBeNull();
    expectAliveAndQuiet();
  });

  it('survives deletes in every mode, during a retry, during an added agent, and twice', async () => {
    await startEntrypoint();
    const finished = await Promise.all([createThread(), createThread()]);
    const [retryThread, addThread] = [finished[0]!, finished[1]!];
    await startRun(retryThread, 'parallel', ['claude']);
    const addRun = await startRun(addThread, 'parallel', ['claude']);
    const retryState = await pollThread(retryThread, 'first answer', isFinished);
    await pollThread(addThread, 'first answer', isFinished);
    const other = await createThread();
    const otherRun = await startRun(other, 'council');

    for (const mode of ['parallel', 'council', 'relay', 'collaborate'] as const) {
      const threadId = await createThread();
      await startRun(threadId, mode);
      await pollThread(threadId, `${mode} stream`, isStreaming);
      expect((await api(`/api/threads/${threadId}`, 'DELETE')).status, mode).toBe(200);
      expect((await api(`/api/threads/${threadId}`, 'DELETE')).status, mode).toBe(404);
    }

    const card = retryState.messages.find((m) => m.role === 'assistant')!;
    expect((await api(`/api/messages/${card.id}/retry`, 'POST', {})).status).toBe(202);
    expect((await api(`/api/threads/${retryThread}`, 'DELETE')).status).toBe(200);
    expect((await api(`/api/runs/${addRun}/add-agent`, 'POST', { agentId: 'grok' })).status).toBe(202);
    expect((await api(`/api/threads/${addThread}`, 'DELETE')).status).toBe(200);

    const survivor = await pollThread(other, 'untouched run', isFinished);
    expect(survivor.runs.find((r) => r.id === otherRun)?.status).toBe('completed');
    // Longer than any of the deleted runs would have needed to finish on the mock transport.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await api('/api/health')).status).toBe(200);
    expectAliveAndQuiet();
  });

  it('answers the DELETE while a CLI child that ignores SIGTERM is being killed', async () => {
    const pidFile = path.join(tmpRoot, 'cli.pid');
    const cli = path.join(tmpRoot, 'claude');
    fs.writeFileSync(
      cli,
      [
        `#!${process.execPath}`,
        `if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }`,
        `process.on('SIGTERM', () => {});`,
        `const text = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } });`,
        `process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: 'fake' }) + '\\n' + text + '\\n');`,
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `setTimeout(() => {}, 20_000);`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    await startEntrypoint({ CLAUDE_TRANSPORT: 'cli', CLAUDE_BIN: cli, SANDBOX_MODE: 'off' });
    const doomed = await createThread();
    const other = await createThread();
    await startRun(doomed, 'parallel', ['claude']);
    await pollThread(doomed, 'partial text', (s) => s.messages.some((m) => m.content === 'partial'));
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));

    const started = Date.now();
    const deletion = api(`/api/threads/${doomed}`, 'DELETE');
    const otherRun = await startRun(other, 'parallel', ['grok']);
    expect((await deletion).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5500);
    expect(() => process.kill(childPid, 0)).toThrow();

    const survivor = await pollThread(other, 'untouched run', isFinished);
    expect(survivor.runs.find((r) => r.id === otherRun)?.status).toBe('completed');
    expect((await api(`/api/threads/${doomed}`)).status).toBe(404);
    expectAliveAndQuiet();
  });

  it('exits cleanly when it is stopped in the middle of a DELETE', async () => {
    const server = await startEntrypoint();
    const doomed = await createThread();
    const kept = await createThread();
    await startRun(doomed, 'council');
    await startRun(kept, 'council');
    await pollThread(doomed, 'stream', isStreaming);

    const deletion = api(`/api/threads/${doomed}`, 'DELETE');
    server.child.kill('SIGTERM');
    const outcome = await deletion.then(
      (res) => res.status,
      () => 'refused',
    );
    expect(await server.exit).toEqual({ code: 0, signal: null });
    expect(server.stderr()).toBe('');

    const db = new DbClient(path.join(tmpRoot, 'data', 'ai-collab.db'));
    try {
      const repo = new Repository(db);
      expect(repo.getThread(doomed) === undefined).toBe(outcome === 200);
      expect(repo.getThread(kept)).toBeDefined();
    } finally {
      db.close();
    }
  });

  it('logs a stray rejected promise instead of exiting', async () => {
    const preload = path.join(tmpRoot, 'reject-on-signal.mjs');
    fs.writeFileSync(
      preload,
      `process.on('SIGUSR2', () => { void Promise.reject(new Error('stray rejection')); });\n`,
    );
    const server = await startEntrypoint({}, ['--import', pathToFileURL(preload).href]);
    server.child.kill('SIGUSR2');

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && server.child.exitCode === null) {
      if (server.log.some((e) => e.msg === 'unhandled_rejection')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(server.log.filter((e) => e.msg === 'unhandled_rejection')).toMatchObject([
      { level: 'error', error: 'stray rejection' },
    ]);
    expect((await api('/api/health')).status).toBe(200);
  });
});

describe('a port that is taken', () => {
  it('is named in one plain sentence that says what to do', async () => {
    const other = net.createServer();
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as net.AddressInfo;
    try {
      await expect(startEntrypoint({ PORT: String(port) })).rejects.toThrow(
        `Server exited with 1: AI-Collab failed to start: another program already uses port ${port}, ` +
          'so end that program, or give AI-Collab another PORT in .env.\n',
      );
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
    // It leaves nothing behind that would keep the next start waiting.
    await startEntrypoint();
    expectAliveAndQuiet();
  });
});

it('a connection waits longer for its next request than whoever is in front of the server would keep it', async () => {
  await startEntrypoint();
  const { headers } = await fetch(`${running!.baseUrl}/api/health`);
  expect(Number(/timeout=(\d+)/.exec(headers.get('keep-alive') ?? '')?.[1])).toBeGreaterThan(90);
});
