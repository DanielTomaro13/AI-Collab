import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, parseEnvFile } from '../src/server/config.js';
import { PROVIDER_IDS, type ProviderId } from '../src/shared/types.js';
import { ApiFailure } from './client.js';
import type { LauncherQuestion, LauncherReply, LauncherRequests } from './launcher.js';

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = path.resolve(BENCH_DIR, '..');
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 12_000;

export interface BenchSettings {
  /** Environment for the isolated server, without its folders and port. */
  env: Record<string, string>;
  /** Existing Grok login folder of the owner, or null when there is none. */
  grokHomeDir: string | null;
  /** Providers the owner configured to use a paid API. */
  apiProviders: ProviderId[];
  mockProviders: ProviderId[];
}

const UNUSED_BINARY = 'ai-collab-bench-not-used';

/**
 * Takes over the owner's provider settings from `.env` and the environment
 * (the environment wins, as in the app) and replaces everything that decides
 * where the server listens, who may reach it and what it may spend.
 */
export function resolveBenchSettings(
  baseEnv: NodeJS.ProcessEnv = process.env,
  envFilePath: string = path.join(REPO_DIR, '.env'),
  providers: readonly ProviderId[] = PROVIDER_IDS,
): BenchSettings {
  const owner = loadConfig(undefined, { baseEnv, envFilePath });
  const using = (transport: string): ProviderId[] =>
    providers.filter((id) => owner.providers[id].transport === transport);
  const apiProviders = using('api');

  const env: Record<string, string> = fs.existsSync(envFilePath)
    ? parseEnvFile(fs.readFileSync(envFilePath, 'utf8'))
    : {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOST: '127.0.0.1',
    ALLOW_NON_LOOPBACK: 'false',
    AI_COLLAB_DEV_NO_AUTH: 'false',
    AI_COLLAB_PUBLIC_URL: '',
    ALLOWED_HOSTS: '',
    TAILSCALE_ALLOWED_LOGINS: '',
    TRACE_INCLUDE_CONTENT: 'false',
    // A benchmark must never move to a paid API on its own.
    AUTO_API_FALLBACK: 'false',
    // Subscription CLIs report an estimated price, which would trip these caps part-way through.
    ...(apiProviders.length === 0 ? { MAX_DAILY_COST_USD: '0', MAX_RUN_COST_USD: '0' } : {}),
  });

  // Auto picks from every provider that is ready, so the ones left out must not be.
  for (const id of PROVIDER_IDS.filter((p) => !providers.includes(p))) {
    env[`${id.toUpperCase()}_TRANSPORT`] = 'cli';
    env[`${id.toUpperCase()}_BIN`] = UNUSED_BINARY;
  }

  const grokHome = owner.paths.grokHomeDir;
  const grokHomeDir = fs.existsSync(grokHome) ? grokHome : null;
  delete env.AI_COLLAB_GROK_HOME_DIR;
  if (grokHomeDir) env.AI_COLLAB_GROK_HOME_DIR = grokHomeDir;

  const codexHome = owner.paths.codexHomeDir;
  delete env.AI_COLLAB_CODEX_HOME_DIR;
  if (fs.existsSync(codexHome)) env.AI_COLLAB_CODEX_HOME_DIR = codexHome;
  return { env, grokHomeDir, apiProviders, mockProviders: using('mock') };
}

export interface BenchServer {
  baseUrl: string;
  cliToken: string;
  /** Temporary folder holding this server's data and CLI sandbox. */
  rootDir: string;
  /** Asks the server for something that the app has no route for. */
  request: LauncherRequest;
  stop(): Promise<void>;
}

export type LauncherRequest = <What extends keyof LauncherRequests>(
  what: What,
  about: LauncherRequests[What][0],
) => Promise<LauncherRequests[What][1]>;

/** Several questions can be on their way at once. A server that is gone answers none of them. */
function requestsTo(child: ChildProcess, exited: Promise<void>): LauncherRequest {
  const waiting = new Map<number, { resolve: (reply: never) => void; reject: (err: Error) => void }>();
  let lastId = 0;
  child.on('message', ({ id, reply, error }: LauncherReply) => {
    const question = waiting.get(id);
    waiting.delete(id);
    if (error) question?.reject(new ApiFailure(error.status, error.code, error.message));
    else question?.resolve(reply as never);
  });
  const giveUp = (): void => {
    for (const { reject } of waiting.values()) reject(new TypeError('The benchmark server is not there any more.'));
    waiting.clear();
  };
  void exited.then(giveUp);
  return (what, about) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      waiting.set(id, { resolve, reject });
      child.send({ id, what, about } satisfies LauncherQuestion, (err) => err && giveUp());
    });
}

export interface StartBenchServerOptions {
  settings: BenchSettings;
  serverDir?: string;
  /** 0 lets the system choose a free port. */
  port?: number;
  keep?: boolean;
  /**
   * Called as soon as there is something to clean up, with a last resort for
   * process exit handlers: it kills the server and deletes its folder at once.
   */
  onStarted?: (destroy: () => void) => void;
}

/** `measured`: the folders whose content decides what a run measures. */
export function describeCheckout(serverDir: string, measured = ['src']): { commit: string | null; modified: boolean } {
  const git = (...args: string[]): string | null => {
    const result = spawnSync('git', ['-C', serverDir, ...args], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  return { commit: git('rev-parse', '--short', 'HEAD'), modified: Boolean(git('status', '--porcelain', '--', ...measured)) };
}

export function assertUsableCheckout(serverDir: string): void {
  if (!fs.existsSync(path.join(serverDir, 'src', 'server', 'index.ts'))) {
    throw new Error(`${serverDir} is not a checkout of this repository (src/server/index.ts is missing).`);
  }
  try {
    createRequire(path.join(serverDir, 'package.json')).resolve('hono');
  } catch {
    throw new Error(`${serverDir} has no installed dependencies. Run "npm ci" in it first.`);
  }
}

export async function startBenchServer(opts: StartBenchServerOptions): Promise<BenchServer> {
  const serverDir = path.resolve(opts.serverDir ?? REPO_DIR);
  assertUsableCheckout(serverDir);
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-bench-')));
  const removeRoot = (): void => {
    // A server that was just killed can still finish creating a file, so try again for a moment.
    if (!opts.keep) fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };

  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--import',
      'tsx',
      path.join(BENCH_DIR, 'launcher.ts'),
      serverDir,
    ],
    {
      // The CLI sandbox closes its working directory's repository to the CLIs, so start where the owner's data lives.
      cwd: REPO_DIR,
      env: {
        ...opts.settings.env,
        PORT: String(opts.port ?? 0),
        AI_COLLAB_DATA_DIR: path.join(rootDir, 'data'),
        AI_COLLAB_SANDBOX_DIR: path.join(rootDir, 'sandbox'),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      // Its own process group, so Ctrl+C reaches only the benchmark, which then stops the runs in order.
      detached: true,
    },
  );
  let stderrTail = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const isRunning = (): boolean => child.exitCode === null && child.signalCode === null;
  opts.onStarted?.(() => {
    if (isRunning()) child.kill('SIGKILL');
    removeRoot();
  });

  const stop = async (): Promise<void> => {
    if (isRunning()) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS);
      await exited;
      clearTimeout(timer);
    }
    removeRoot();
  };

  try {
    const ready = await new Promise<{ baseUrl: string; cliToken: string }>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('The benchmark server did not start within 60 seconds.')),
        START_TIMEOUT_MS,
      );
      child.once('message', (message) => {
        clearTimeout(timer);
        resolve(message as { baseUrl: string; cliToken: string });
      });
      child.once('error', reject);
      void exited.then(() => {
        clearTimeout(timer);
        reject(new Error(`The benchmark server stopped during start-up. ${stderrTail.trim()}`));
      });
    });
    return { ...ready, rootDir, request: requestsTo(child, exited), stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
