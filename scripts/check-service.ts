import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/server/config.js';

export interface ServiceCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  summary: string;
  detail?: string;
}

const LAUNCHD_LABEL = 'com.ai-collab.server';
const ERROR_LOG = 'data/logs/launchd-stderr.log';

type Run = (binary: string, args: string[]) => Promise<{ ok: boolean; stdout: string }>;

/** The service that starts AI-Collab at login. Null when it is not installed. */
export interface Service {
  /** False when macOS does not know it, although its file is there. */
  loaded: boolean;
  /** What macOS calls its state, such as `running`. */
  state: string | null;
  lastExitCode: string | null;
}

/** Reads what `launchctl print` says. The first `state` is the one of the service itself. */
export function readService(print: { ok: boolean; stdout: string }): Service {
  return {
    loaded: print.ok,
    state: /^\s*state = (.+?)\s*$/m.exec(print.stdout)?.[1] ?? null,
    lastExitCode: /^\s*last exit code = (\d+)/m.exec(print.stdout)?.[1] ?? null,
  };
}

export async function findService(run: Run): Promise<Service | null> {
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  if (!fs.existsSync(plist)) return null;
  return readService(await run('/bin/launchctl', ['print', `gui/${process.getuid?.() ?? 501}/${LAUNCHD_LABEL}`]));
}

/** Whether AI-Collab itself answers at its port, and not some other program. */
export async function appAnswers(config: AppConfig): Promise<boolean> {
  try {
    const host = config.host.includes(':') ? `[${config.host}]` : config.host;
    const res = await fetch(`http://${host}:${config.port}/api/health`, { signal: AbortSignal.timeout(1_500) });
    return res.ok && ((await res.json()) as { status?: unknown }).status === 'ok';
  } catch {
    return false;
  }
}

export function checkService(service: Service | null, answers: boolean): ServiceCheck {
  const name = 'Service on this Mac';
  if (!service) {
    return { name, status: 'warn', summary: 'not installed, so AI-Collab does not start by itself. Run: npm run deploy:mac' };
  }
  if (answers) return { name, status: 'pass', summary: 'installed, and AI-Collab answers' };
  if (!service.loaded) {
    return {
      name,
      status: 'fail',
      summary: 'installed, but macOS has not loaded it, so AI-Collab is not running',
      detail: 'Run: ./scripts/install-launchd.sh',
    };
  }
  // Right after a restart macOS can wait a few seconds. Only an error code says that something is wrong.
  const failed = service.lastExitCode !== null && service.lastExitCode !== '0';
  if (service.state === 'running' || !failed) {
    return {
      name,
      status: 'warn',
      summary: 'AI-Collab is starting and does not answer yet. After an update this can take a few minutes',
      detail: `If this stays, look at the end of ${ERROR_LOG}.`,
    };
  }
  // What macOS says (EX_CONFIG) when it finds no program to start. Then nothing is in the log.
  if (service.lastExitCode === '78') {
    return {
      name,
      status: 'fail',
      summary: 'macOS cannot start AI-Collab. Node.js or the folder of AI-Collab is no longer where it was',
      detail: 'Run: ./scripts/install-launchd.sh',
    };
  }
  return {
    name,
    status: 'fail',
    summary: `AI-Collab does not run. macOS tries to start it again and again, and it ended with code ${service.lastExitCode}`,
    detail: `The end of ${ERROR_LOG} says why. After you have put it right: ./scripts/install-launchd.sh`,
  };
}

export async function checkPort(config: AppConfig, service: Service | null, answers: boolean): Promise<ServiceCheck> {
  const { host, port } = config;
  const name = `Port (${host}:${port})`;
  if (answers) return { name, status: 'pass', summary: 'in use by AI-Collab, which answers' };

  const problem = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    const server = net.createServer();
    server.once('error', resolve);
    server.once('listening', () => server.close(() => resolve(null)));
    server.listen(port, host);
  });
  if (!problem) {
    return service
      ? { name, status: 'warn', summary: 'free, but the service should be using it' }
      : { name, status: 'pass', summary: 'free' };
  }
  if (problem.code === 'EADDRINUSE') {
    return {
      name,
      status: 'warn',
      summary: 'something uses this port and does not answer like AI-Collab',
      detail: 'If AI-Collab has just been started, wait a moment. Otherwise set another PORT in .env, or stop the other program.',
    };
  }
  return { name, status: 'fail', summary: `cannot be used (${problem.code ?? 'error'})`, detail: problem.message };
}
