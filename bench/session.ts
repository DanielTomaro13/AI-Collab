import path from 'node:path';
import type { BuiltInId, ProviderId } from '../src/shared/types.js';
import type { BenchIo } from './cli.js';
import { BenchClient } from './client.js';
import type { BenchSettingsRecord } from './report.js';
import { readAvailability, type Availability } from './runner.js';
import { REPO_DIR, resolveBenchSettings, startBenchServer, type BenchServer } from './server.js';

export interface SessionOptions {
  providers: BuiltInId[];
  out: string | null;
  serverDir: string;
  port: number;
  keep: boolean;
  yes: boolean;
}

/** One run of the benchmark: its temporary server, and who is ready there. */
export interface Session {
  server: BenchServer;
  client: BenchClient;
  availability: Availability;
  providers: BenchSettingsRecord['providers'];
  ready: ProviderId[];
  mock: boolean;
  signal: AbortSignal;
  started: Date;
  outDir: string;
}

const timestamp = (date: Date): string => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

/** Starts a temporary server and looks who is ready. Whatever happens in `work`, the server is stopped. */
export async function withSession(
  options: SessionOptions,
  io: BenchIo,
  work: (session: Session) => Promise<number>,
): Promise<number> {
  const settings = resolveBenchSettings(io.baseEnv, io.envFilePath, options.providers);
  const signal = io.signal ?? new AbortController().signal;
  const started = new Date();
  io.stderr('Starting a temporary server.\n');
  const server = await startBenchServer({
    settings,
    serverDir: options.serverDir,
    port: options.port,
    keep: options.keep,
    onStarted: io.onServer,
  });
  try {
    if (signal.aborted) return 130;
    const client = new BenchClient(server.baseUrl, server.cliToken);
    const health = await client.health(true);
    const availability = readAvailability(options.providers, health);
    const providers = Object.fromEntries(
      [...availability].map(([id, reason]) => [
        id,
        { transport: health.find((h) => h.provider === id)?.transport ?? 'unknown', available: reason === null, reason },
      ]),
    );
    for (const [id, reason] of availability) if (reason) io.stderr(`Skipping ${id}: ${reason}\n`);
    const ready = [...availability].filter(([, reason]) => reason === null).map(([id]) => id);
    const mock = ready.some((id) => providers[id]!.transport === 'mock');
    const outDir = path.resolve(options.out ?? path.join(REPO_DIR, 'bench-results', timestamp(started)));
    const code = await work({ server, client, availability, providers, ready, mock, signal, started, outDir });
    if (options.keep) io.stderr(`Temporary data kept in ${server.rootDir}\n`);
    return code;
  } finally {
    await server.stop();
  }
}

/** Asks before anything is spent, unless only the mock provider would answer. */
export async function mayStart({ ready, providers }: Session, io: BenchIo, yes: boolean, calls: number): Promise<boolean> {
  const uses = (transport: string): boolean => ready.some((id) => providers[id]!.transport === transport);
  if (yes || ready.every((id) => providers[id]!.transport === 'mock')) return true;
  if (uses('api')) io.stderr('At least one provider uses a paid API.\n');
  if (!io.confirm) {
    io.stderr('Nobody can confirm here. Add --yes to start.\n');
    return false;
  }
  return io.confirm(`This makes up to ${calls} model calls. Continue? [y/N] `);
}
