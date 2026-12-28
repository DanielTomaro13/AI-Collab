import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = ['tsx', '--disable-warning=ExperimentalWarning'];

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export interface SecuredServer {
  url: string;
  /** Runs the command the owner runs on the Mac: `pair` or `revoke-all`. */
  auth: (command: string) => Promise<string>;
  stop: () => Promise<void>;
}

/** A second server with mock agents, which asks every device to sign in. */
export async function startSecuredServer(): Promise<SecuredServer> {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-collab-e2e-auth-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    AI_COLLAB_DATA_DIR: path.join(dir, 'data'),
    AI_COLLAB_SANDBOX_DIR: path.join(dir, 'sandbox'),
    AI_COLLAB_DEFAULT_TRANSPORT: 'mock',
    AI_COLLAB_DEV_NO_AUTH: 'false',
    TAILSCALE_ALLOWED_LOGINS: '',
    PUBLIC_URL: '',
    CAFFEINATE_MODE: 'off',
    LOG_LEVEL: 'warn',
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
    auth: async (command) =>
      (await promisify(execFile)('npx', [...TSX, 'scripts/auth-cli.ts', command], {
        cwd: ROOT,
        env,
      })).stdout,
    stop: async () => {
      const ended = new Promise((resolve) => child.once('exit', resolve));
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      await ended;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export interface Proxy {
  url: string;
  /** Requests stay open without an answer, like with a Mac that sleeps. */
  hang: boolean;
  /** Replaces what the server sends for a path. */
  replace: Record<string, { status: number; type: string; body: string }>;
  stop: () => Promise<void>;
}

/** Stands between the browser and the server, so that the server can seem to be gone. */
export async function startProxy(target: string): Promise<Proxy> {
  const to = new URL(target);
  const server = http.createServer((req, res) => {
    if (proxy.hang) return;
    const replaced = proxy.replace[req.url ?? ''];
    if (replaced) {
      res.writeHead(replaced.status, { 'content-type': replaced.type }).end(replaced.body);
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
    hang: false,
    replace: {},
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  return proxy;
}
