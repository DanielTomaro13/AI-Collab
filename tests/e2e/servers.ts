import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NO_ENV_FILE } from '../no-env-file.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = ['tsx', '--disable-warning=ExperimentalWarning'];

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export interface OwnServer {
  url: string;
  /** Holds its data and nothing else. */
  dir: string;
  /** Runs a script the owner runs on the Mac, and returns what it says. */
  run: (script: string, ...args: string[]) => Promise<string>;
  stop: () => Promise<void>;
}

/** A second server with mock agents and data of its own. */
export async function startOwnServer(settings: Record<string, string> = {}): Promise<OwnServer> {
  const port = await freePort();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-e2e-own-')));
  const env: NodeJS.ProcessEnv = {
    ...NO_ENV_FILE,
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    AI_COLLAB_DATA_DIR: path.join(dir, 'data'),
    AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox'),
    AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
    AI_COLLAB_DEV_NO_AUTH: 'true',
    TAILSCALE_ALLOWED_LOGINS: '',
    PUBLIC_URL: '',
    CAFFEINATE_MODE: 'off',
    LOG_LEVEL: 'warn',
    ...settings,
  };
  // Its own process group, because npx starts the server as a child of a child.
  const child = spawn('npx', [...TSX, 'src/server/index.ts'], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
    detached: true,
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (!(await fetch(`${url}/api/health`).then((r) => r.ok, () => false))) {
    if (Date.now() > deadline) throw new Error('The second server did not start.');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return {
    url,
    dir,
    run: async (script, ...args) =>
      (await promisify(execFile)('npx', [...TSX, `scripts/${script}`, ...args], { cwd: ROOT, env })).stdout,
    stop: async () => {
      // The server may need a little longer than the program that has started it, and it still writes in its folder.
      const isThere = (signal: NodeJS.Signals | 0): boolean => {
        try {
          return child.pid !== undefined && process.kill(-child.pid, signal);
        } catch {
          return false;
        }
      };
      isThere('SIGTERM');
      for (const latest = Date.now() + 20_000; isThere(0) && Date.now() < latest; ) await new Promise((resolve) => setTimeout(resolve, 50));
      isThere('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export interface SecuredServer extends OwnServer {
  /** Runs the command the owner runs on the Mac: `pair` or `revoke-all`. */
  auth: (command: string) => Promise<string>;
}

/** A second server, which asks every device to sign in. */
export async function startSecuredServer(settings: Record<string, string> = {}): Promise<SecuredServer> {
  const server = await startOwnServer({ ...settings, AI_COLLAB_DEV_NO_AUTH: 'false' });
  return { ...server, auth: (command) => server.run('auth-cli.ts', command) };
}

/** `hang` leaves the request open, like a Mac that sleeps. `drop` ends the connection. */
type Instead = { status: number; type: string; body: string } | 'hang' | 'drop' | null;

export interface Proxy {
  url: string;
  /** What happens instead of asking the server for this path. Null asks the server. */
  instead: (path: string) => Instead;
  stop: () => Promise<void>;
}

export const json = (status: number, body: unknown) => ({
  status,
  type: 'application/json',
  body: JSON.stringify(body),
});

/**
 * Stands between the browser and the server, so that the server can seem to be gone. Unlike
 * `page.route` it also works for WebKit on a busy machine, which now and then loses a request there.
 */
export async function startProxy(target: string): Promise<Proxy> {
  const to = new URL(target);
  const server = http.createServer((req, res) => {
    const instead = proxy.instead(req.url ?? '');
    if (instead === 'hang') return;
    if (instead === 'drop') {
      req.socket.destroy();
      return;
    }
    if (instead) {
      res.writeHead(instead.status, { 'content-type': instead.type }).end(instead.body);
      return;
    }
    const headers = { ...req.headers, host: to.host };
    if (headers.origin) headers.origin = to.origin;
    if (headers.referer) headers.referer = to.origin;
    const onward = http.request(
      { host: to.hostname, port: to.port, method: req.method, path: req.url, headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        // An event stream has nothing to say at first, and the browser waits for the headers.
        res.flushHeaders();
        answer.pipe(res);
      },
    );
    onward.on('error', () => res.destroy());
    res.on('close', () => onward.destroy());
    req.pipe(onward);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proxy: Proxy = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    instead: () => null,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return proxy;
}
