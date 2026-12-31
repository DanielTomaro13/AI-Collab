import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve, type ServerType } from '@hono/node-server';
import QRCode from 'qrcode';
import { ProviderCircuitBreaker } from './adapters/circuit-breaker.js';
import type { MockFaultOptions } from './adapters/mock.js';
import { AdapterRegistry } from './adapters/registry.js';
import { ProviderSemaphore } from './adapters/semaphore.js';
import { createUsageRecorder } from './adapters/usage.js';
import { PROVIDER_IDS, type AgentMap, type ProviderAdapter } from '../shared/types.js';
import { removeUnreferencedAttachments } from './attachments.js';
import {
  acquirePidLock,
  reconcileOnBoot,
  releasePidLock,
  spawnCaffeinate,
  type BootReconciliationResult,
  type CaffeinateHandle,
} from './boot.js';
import { FileChanges } from './changes/service.js';
import { systemClock, type Clock } from './clock.js';
import { loadConfig, type AppConfig, type LoadConfigOptions } from './config.js';
import { openServiceWith } from './connections/client.js';
import { createConnections, type Connections } from './connections/index.js';
import { keysOf } from './connections/keys.js';
import { openProgram, stopPrograms } from './connections/program.js';
import { ConnectionStore } from './connections/store.js';
import { DbClient, checkpointWal } from './db/client.js';
import { Repository } from './db/repo.js';
import { HookRegistry } from './hooks/registry.js';
import { createSecretGuardHook } from './hooks/secret-guard.js';
import { createLibrary, type Library } from './library/index.js';
import { createMemory } from './memory/memory.js';
import { MemoryStore } from './memory/store.js';
import { createLogger, type Logger } from './logger.js';
import { createMachines, type Machines, type MachinesDeps } from './machines/index.js';
import { createProject } from './machines/project/index.js';
import { PRETEND_SETUP, readSetup, writeSetup } from './machines/setup.js';
import { triedOf } from './machines/tried.js';
import { TraceStore } from './observability/trace.js';
import { OrchestrationEngine } from './orchestrator/engine.js';
import { ThreadEventBus } from './orchestrator/event-bus.js';
import { WebPushService, type WebPushSender } from './push/web-push.js';
import { createApp, type CreateAppResult } from './routes/app.js';
import { createSchedules, type Schedules } from './schedules/index.js';
import { createPairingOffer, ensureCliToken, resolvePublicBaseUrl } from './security/auth.js';
import { createWorkflowRunner, type WorkflowRunner } from './workflows/index.js';

const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
/** One that hangs is switched off by its own clock, or at the next start. */
const MACHINES_END_WAIT_MS = 10_000;
const RUN_EVENT_PRUNE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const RUN_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
/** A disk that does not answer can hold up a call for minutes. The app starts without that folder. */
const RECOVERY_WAIT_MS = 20_000;
const LAST_WRITES_WAIT_MS = 5_000;
/** They stand on a locked phone, so they name nothing. */
const CONNECTION_NOTICES = {
  question: 'An agent needs your yes. Tap to look.',
  sign_in: 'A connection needs your sign-in on the Mac.',
};

export interface StartServerOptions {
  /** Pre-built config (takes precedence over `envOverrides`). */
  config?: AppConfig;
  /** Env overrides passed to `loadConfig`. */
  envOverrides?: Partial<Record<string, string>>;
  /** Options passed to `loadConfig` (e.g. `{ envFilePath: null }` in tests). */
  configOptions?: LoadConfigOptions;
  /** Optional custom public static directory (defaults to `dist/public`). */
  publicDir?: string;
  /** What comes with the app for the library (defaults to `library/` beside `src/`). */
  libraryDir?: string;
  /** Optional adapter overrides for testing. */
  primaryAdapterOverrides?: AgentMap<ProviderAdapter>;
  /** Optional mock fault options when using mock transport. */
  mockOptions?: AgentMap<MockFaultOptions>;
  /** Optional custom Web Push sender for testing. */
  pushSender?: WebPushSender;
  /** Skip PID lock acquisition (useful in parallel unit/integration tests). */
  skipPidLock?: boolean;
  /** Skip spawning macOS `caffeinate` (useful in tests). */
  skipCaffeinate?: boolean;
  /** Skip printing initial pairing QR code to stdout/stderr. */
  skipStartupQr?: boolean;
  /** Skip registering process `SIGTERM`/`SIGINT` listeners (useful in tests). */
  skipSignalHandlers?: boolean;
  /** Custom SSE heartbeat interval in ms (default: 15000). */
  sseHeartbeatIntervalMs?: number;
  /** The time and the timers of what the app does by itself. */
  clock?: Clock;
  /** For tests of workspaces, which want another place or shorter times. */
  machines?: Partial<MachinesDeps>;
  /** Optional explicit server boot ID (defaults to random UUID). */
  bootId?: string;
}

export interface RunningServer {
  readonly bootId: string;
  readonly config: AppConfig;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly cliToken: string;
  readonly logger: Logger;
  readonly db: DbClient;
  readonly repo: Repository;
  readonly hooks: HookRegistry;
  readonly traceStore: TraceStore;
  readonly adapters: AdapterRegistry;
  readonly eventBus: ThreadEventBus;
  readonly engine: OrchestrationEngine;
  readonly changes: FileChanges;
  readonly connections: Connections;
  readonly machines: Machines;
  readonly pushService: WebPushService;
  readonly library: Library;
  readonly workflows: WorkflowRunner;
  readonly schedules: Schedules;
  readonly reconciliation: BootReconciliationResult;
  readonly app: CreateAppResult['app'];
  readonly httpServer: ServerType;
  readonly closeAllStreams: () => number;
  shutdown(): Promise<void>;
}

/** Resolves with `work`, or after `ms` while `work` goes on. */
async function atMost(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** Closes the way to them, and ends the programs that were started for them on this Mac. */
async function endConnections(connections: Connections, logger: Logger): Promise<void> {
  for (const end of [() => connections.stop(), stopPrograms]) {
    await end().catch((err: unknown) => {
      logger.warn('shutdown_connections_error', { error: err instanceof Error ? err.message : String(err) });
    });
  }
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort on restricted filesystems
  }
}

async function printInitialPairingBanner(
  repo: Repository,
  config: AppConfig,
  boundPort: number,
  logger: Logger,
): Promise<void> {
  try {
    const offer = createPairingOffer(repo, config, { boundPort });
    const qrAscii = await QRCode.toString(offer.qrUrl, {
      type: 'terminal',
      small: true,
    });
    const expiresIso = new Date(offer.expiresAt).toLocaleTimeString();

    const banner = [
      '',
      '====================================================================',
      '  AI-Collab First-Time Device Pairing (No Active Sessions Found)',
      '====================================================================',
      qrAscii.trimEnd(),
      `  PIN:     ${offer.pin}  (expires at ${expiresIso}, 5 attempts max)`,
      `  Origin:  ${resolvePublicBaseUrl(config, boundPort)}`,
      '  Tip:     Run `npm run auth:pair` later to pair another device.',
      '====================================================================',
      '',
    ].join('\n');

    if (!process.stderr.isTTY) {
      logger.info('startup_pairing_required', {
        hint: 'Pairing PIN/QR suppressed because stderr is not a TTY. Run `npm run auth:pair` to pair a device.',
      });
      return;
    }

    process.stderr.write(banner);
  } catch (err) {
    logger.warn('startup_pairing_qr_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * How long a connection may wait for its next request. Whoever is in front must be the first to close it, as `tailscale serve`
 * does after about 90 seconds: otherwise a request can meet a connection that is just being closed, and is lost.
 */
const KEEP_ALIVE_MS = 120_000;

const PORT_TAKEN = (port: number): string =>
  `another program already uses port ${port}, so end that program, or give AI-Collab another PORT in .env.`;

export async function startServer(overrides: StartServerOptions = {}): Promise<RunningServer> {
  // Enforce private owner-only default file creation mask before touching any state files
  process.umask(0o077);

  const config =
    overrides.config ?? loadConfig(overrides.envOverrides, overrides.configOptions);

  // 1. Ensure private 0700 state directories
  ensurePrivateDir(config.paths.dataDir);
  ensurePrivateDir(config.paths.tracesDir);
  ensurePrivateDir(config.paths.logsDir);
  ensurePrivateDir(config.paths.attachmentsDir);
  ensurePrivateDir(config.paths.grokHomeDir);
  ensurePrivateDir(config.paths.claudeHomeDir);
  ensurePrivateDir(config.paths.antigravityHomeDir);
  ensurePrivateDir(config.paths.sandboxDir);

  // 2. Single-instance PID lock
  const usePidLock = !overrides.skipPidLock;
  if (usePidLock) {
    await acquirePidLock(config.paths.pidLockPath);
  }

  let db: DbClient | null = null;
  let eventBus: ThreadEventBus | null = null;
  let adapters: AdapterRegistry | null = null;
  let caffeinate: CaffeinateHandle | null = null;
  let connections: Connections | null = null;
  let machines: Machines | null = null;
  let walCheckpointTimer: ReturnType<typeof setInterval> | null = null;
  let runEventPruneTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const logger = createLogger(config.logLevel, path.join(config.paths.logsDir, 'server.log'));
    const bootId = overrides.bootId ?? crypto.randomUUID();
    const clock = overrides.clock ?? systemClock;

    // 3. Initialize SQLite WAL DB & Repository
    db = new DbClient(config.paths.dbPath);
    if (db.upgradeCopyPath) {
      logger.info('database_upgraded', { copyOfOldDatabase: db.upgradeCopyPath });
    }
    const repo = new Repository(db, config.paths.attachmentsDir);

    // 4. Thread-scoped SSE event bus
    eventBus = new ThreadEventBus(repo, { logger });

    // 5. Boot crash & orphan reconciliation BEFORE binding HTTP
    const reconciliation = await reconcileOnBoot(repo, eventBus, logger, bootId);

    try {
      removeUnreferencedAttachments(config.paths.attachmentsDir, repo);
    } catch (err) {
      logger.warn('attachment_sweep_failed', { error: err instanceof Error ? err.message : String(err) });
    }

    // Files that were half written to a project folder are put right before anybody can ask for more.
    const bus = eventBus;
    let engineOf: OrchestrationEngine | null = null;
    const changes = new FileChanges({
      config,
      repo,
      logger,
      publish: (event) => {
        bus.publish(event);
        // What was decided about a change is also how it stands with the project in the workspace.
        const { threadId } = event;
        if (threadId && machines?.project.of(threadId)) bus.publish({ threadId, type: 'machine.updated', payload: { ...machines.newsOf(threadId) } });
      },
      isDeleting: (threadId) => engineOf?.isDeleting(threadId) ?? false,
    });
    await atMost(changes.recover(), RECOVERY_WAIT_MS);

    // 6. Lifecycle hooks + built-in outbound secret guardrail
    const hooks = new HookRegistry();
    hooks.onBeforeTurn('secret-guard', createSecretGuardHook(config.secretGuardMode));

    // 7. Metadata-only JSONL trace store
    const traceStore = new TraceStore({
      dataDir: config.dataDir,
      includeContent: config.traceIncludeContent,
      logger,
    });

    // 8. Provider semaphore, circuit breaker & adapter registry
    const semaphore = new ProviderSemaphore({
      maxGlobal: config.maxConcurrentChildren,
      maxPerProvider: config.maxConcurrentPerProvider,
    });
    const circuitBreaker = new ProviderCircuitBreaker(repo);

    adapters = new AdapterRegistry({
      config,
      circuitStore: repo,
      logger,
      semaphore,
      circuitBreaker,
      linked: { db, dataDir: config.dataDir },
      primaryOverrides: overrides.primaryAdapterOverrides,
      mockOptions: overrides.mockOptions,
      onRateLimit: createUsageRecorder({ repo, eventBus, logger }),
      lifecycle: {
        onSpawn: (proc) => {
          try {
            repo.registerProcess({
              pid: proc.pid,
              pgid: proc.pgid,
              runId: proc.runId,
              messageId: proc.messageId ?? null,
              provider: proc.provider,
              cmdBasename: proc.cmdBasename,
              serverBootId: bootId,
              startedAt: Date.now(),
            });
          } catch {
            // Best-effort process registration
          }
        },
        onExit: (pid) => {
          try {
            repo.unregisterProcess(pid);
          } catch {
            // Best-effort process cleanup
          }
        },
      },
    });

    // 9. Web Push service + on_run_complete observer hook
    const pushService = new WebPushService({
      config,
      repo,
      logger,
      sender: overrides.pushSender,
    });

    hooks.onRunComplete('web-push', async (ctx) => {
      await pushService.notifyRunComplete(ctx, { waiting: changes.waitingFrom(ctx.threadId, ctx.runId), made: machines?.countMade(ctx.runId) ?? 0 });
    });

    // The services of the owner, for turns that may use them. Steps of an earlier start are closed before anybody asks.
    const programDeps = { config, db, bootId, keys: keysOf(config.dataDir) };
    connections = createConnections({
      db,
      config,
      logger,
      openService: openServiceWith(config, { openProgram: (connection, signal) => openProgram(connection, signal, programDeps) }),
      publish: ({ threadId, runId, messageId, waiting }) =>
        bus.publish({ threadId, runId, type: 'tools.updated', payload: { messageId, waiting } }),
      notify: (what, threadId) => {
        // Nobody can answer a question any more once its time is over.
        const lifetimeSeconds = what === 'question' ? Math.ceil(config.toolYesTimeoutMs / 1_000) : undefined;
        pushService.tell(threadId, CONNECTION_NOTICES[what], lifetimeSeconds).catch((err: unknown) => {
          logger.warn('connection_notice_failed', { error: err instanceof Error ? err.message : String(err) });
        });
      },
    });
    connections.recover();

    // A computer of its own for a conversation, where that was set up. What was left on by an earlier start goes off.
    if (config.pretendMachines && !readSetup(db, config)) writeSetup(db, config, PRETEND_SETUP, Date.now());
    machines = createMachines({
      project: { create: createProject, repo, changes, triedOf },
      ...overrides.machines, db, config, clock, logger, publish: ({ payload, ...event }) => void bus.publish({ ...event, payload: { ...payload } }),
    });
    machines.recover();
    const activeMachines = machines;

    // Everything that starts now asks which agents can use them.
    if (new ConnectionStore(db).usable().length > 0 || readSetup(db, config)) await adapters.learnVersions(PROVIDER_IDS);

    // 10. Orchestration Engine
    const engine = new OrchestrationEngine({
      config,
      repo,
      adapters,
      eventBus,
      hooks,
      changes,
      connections,
      machines,
      memory: createMemory(new MemoryStore(db), adapters, logger),
      traceStore,
      logger,
      serverBootId: bootId,
      clock,
    });
    engineOf = engine;

    const library = createLibrary({ config, repo, logger, libraryDir: overrides.libraryDir });
    const parts = { config, repo, adapters, engine, eventBus, hooks, library, push: pushService, clock, logger };
    const workflows = createWorkflowRunner(parts);
    const schedules = createSchedules({ ...parts, runner: workflows });

    // 11. Local loopback CLI token (0600)
    const cliToken = ensureCliToken(config.paths.cliTokenPath);

    // 12. Build Hono app
    let boundPort: number | undefined = config.port > 0 ? config.port : undefined;
    const { app, closeAllStreams, waiting } = createApp({
      config,
      repo,
      adapters,
      eventBus,
      engine,
      changes,
      traceStore,
      pushService,
      logger,
      cliToken,
      getBoundPort: () => boundPort,
      publicDir: overrides.publicDir,
      sseHeartbeatIntervalMs: overrides.sseHeartbeatIntervalMs,
      library,
      workflows,
      schedules,
      machines,
    });

    // 13. Start HTTP server via @hono/node-server
    const { httpServer, actualPort } = await new Promise<{
      httpServer: ServerType;
      actualPort: number;
    }>((resolve, reject) => {
      let settled = false;
      const srv = serve(
        {
          fetch: app.fetch,
          hostname: config.host,
          port: config.port,
          serverOptions: { keepAliveTimeout: KEEP_ALIVE_MS },
        },
        (info) => {
          if (settled) return;
          settled = true;
          boundPort = info.port;
          resolve({ httpServer: srv, actualPort: info.port });
        },
      );

      srv.once('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        reject(err.code === 'EADDRINUSE' ? new Error(PORT_TAKEN(config.port)) : err);
      });
    });

    waiting.start();
    workflows.start();
    schedules.start();

    const hostLabel = config.host === '::1' ? '[::1]' : config.host;
    const baseUrl = `http://${hostLabel}:${actualPort}`;

    logger.info('server_listening', {
      bootId,
      host: config.host,
      port: actualPort,
      publicUrl: config.publicUrl,
      devNoAuth: config.devNoAuth,
      defaultTransport: config.defaultTransport,
      sandboxMode: config.sandboxMode,
    });

    // 14. Signal-safe macOS caffeinate child
    if (!overrides.skipCaffeinate) {
      caffeinate = spawnCaffeinate(config.caffeinateMode, logger);
    }

    // 15. Periodic idle WAL checkpoint (PASSIVE every 5 minutes)
    const activeDb = db;
    walCheckpointTimer = setInterval(() => {
      if (activeDb.isClosed) return;
      try {
        checkpointWal(activeDb.db, 'PASSIVE');
      } catch (err) {
        logger.warn('periodic_wal_checkpoint_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, WAL_CHECKPOINT_INTERVAL_MS);
    if (typeof walCheckpointTimer.unref === 'function') {
      walCheckpointTimer.unref();
    }

    // 15b. Periodic run_events pruning so streaming deltas cannot grow unbounded.
    // pruneOldEvents() updates thread_event_floor.min_retained_seq before deleting.
    const pruneRepo = repo;
    runEventPruneTimer = setInterval(() => {
      if (activeDb.isClosed) return;
      try {
        const result = pruneRepo.pruneOldEvents(Date.now() - RUN_EVENT_RETENTION_MS);
        if (result.deletedCount > 0) {
          logger.info('run_events_pruned', {
            deletedCount: result.deletedCount,
            updatedThreads: result.updatedThreads,
          });
        }
        new ConnectionStore(activeDb).forgetOldResults(Date.now());
        new MemoryStore(activeDb).tidy();
        activeMachines.tidy();
      } catch (err) {
        logger.warn('periodic_run_event_prune_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, RUN_EVENT_PRUNE_INTERVAL_MS);
    if (typeof runEventPruneTimer.unref === 'function') {
      runEventPruneTimer.unref();
    }

    // 16. First-boot pairing QR + PIN when auth is enabled and zero active sessions exist
    if (!config.devNoAuth && !overrides.skipStartupQr) {
      const activeSessions = repo.listActiveSessions();
      if (activeSessions.length === 0) {
        await printInitialPairingBanner(repo, config, actualPort, logger);
      }
    }

    // 17. Graceful shutdown handler
    let shutdownPromise: Promise<void> | null = null;
    const activeEventBus = eventBus;
    const activeAdapters = adapters;
    const activeConnections = connections;

    const removeSignalListeners: Array<() => void> = [];

    const shutdown = (): Promise<void> => {
      if (shutdownPromise) return shutdownPromise;

      shutdownPromise = (async () => {
        logger.info('server_shutdown_started', { bootId });

        // First whatever starts something by itself.
        schedules.stop();
        workflows.stop();
        waiting.stop();
        for (const remove of removeSignalListeners) {
          remove();
        }
        removeSignalListeners.length = 0;

        if (walCheckpointTimer) {
          clearInterval(walCheckpointTimer);
          walCheckpointTimer = null;
        }

        if (runEventPruneTimer) {
          clearInterval(runEventPruneTimer);
          runEventPruneTimer = null;
        }

        // Stop accepting new HTTP connections while draining active runs
        const closeHttpPromise = new Promise<void>((resolve) => {
          try {
            httpServer.close(() => resolve());
            // Force-close idle keep-alive sockets if supported in Node 25
            if ('closeIdleConnections' in httpServer && typeof httpServer.closeIdleConnections === 'function') {
              httpServer.closeIdleConnections();
            }
          } catch {
            resolve();
          }
        });

        try {
          await engine.shutdownAll();
        } catch (err) {
          logger.warn('shutdown_engine_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        // No turn is left that could use them.
        await endConnections(activeConnections, logger);
        // Before the database closes, so that it is written down what each of them takes.
        await atMost(activeMachines.end().catch((err: unknown) => {
          logger.warn('shutdown_workspaces_error', { error: err instanceof Error ? err.message : String(err) });
        }), MACHINES_END_WAIT_MS);

        await atMost(changes.noWriters(), LAST_WRITES_WAIT_MS);

        try {
          closeAllStreams();
        } catch {
          // Best-effort
        }

        try {
          activeEventBus.dispose();
        } catch {
          // Best-effort
        }

        try {
          await activeAdapters.dispose();
        } catch (err) {
          logger.warn('shutdown_adapters_error', {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        // Wait briefly for HTTP server socket closure
        await Promise.race([
          closeHttpPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);

        if (caffeinate) {
          caffeinate.stop();
          caffeinate = null;
        }

        if (!activeDb.isClosed) {
          try {
            checkpointWal(activeDb.db, 'TRUNCATE');
          } catch {
            // Ignore checkpoint errors on shutdown
          }
          activeDb.close();
        }

        if (usePidLock) {
          releasePidLock(config.paths.pidLockPath);
        }

        logger.info('server_shutdown_complete', { bootId });
      })();

      return shutdownPromise;
    };

    if (!overrides.skipSignalHandlers) {
      const onSigTerm = () => {
        void shutdown().finally(() => {
          process.exit(0);
        });
      };
      const onSigInt = () => {
        void shutdown().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGTERM', onSigTerm);
      process.once('SIGINT', onSigInt);
      removeSignalListeners.push(
        () => process.off('SIGTERM', onSigTerm),
        () => process.off('SIGINT', onSigInt),
      );
    }

    return {
      bootId,
      config,
      host: config.host,
      port: actualPort,
      baseUrl,
      cliToken,
      logger,
      db: activeDb,
      repo,
      hooks,
      traceStore,
      adapters: activeAdapters,
      eventBus: activeEventBus,
      engine,
      changes,
      connections: activeConnections,
      machines: activeMachines,
      pushService,
      library,
      workflows,
      schedules,
      reconciliation,
      app,
      httpServer,
      closeAllStreams,
      shutdown,
    };
  } catch (err) {
    if (walCheckpointTimer) {
      clearInterval(walCheckpointTimer);
    }
    if (runEventPruneTimer) {
      clearInterval(runEventPruneTimer);
    }
    if (caffeinate) {
      caffeinate.stop();
    }
    if (eventBus) {
      try {
        eventBus.dispose();
      } catch {
        // Ignore
      }
    }
    if (adapters) {
      try {
        await adapters.dispose();
      } catch {
        // Ignore
      }
    }
    await connections?.stop().catch(() => undefined);
    await machines?.end().catch(() => undefined);
    if (db && !db.isClosed) {
      try {
        db.close();
      } catch {
        // Ignore
      }
    }
    if (usePidLock) {
      releasePidLock(config.paths.pidLockPath);
    }
    throw err;
  }
}

function isDirectEntrypoint(): boolean {
  try {
    const argvPath = process.argv[1];
    if (!argvPath) return false;
    const currentFile = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryFile = fs.realpathSync(path.resolve(argvPath));
    return currentFile === entryFile;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  startServer()
    .then(({ logger }) => {
      // Last resort only: every promise should be handled where it is created. Without a listener
      // Node would exit and take every running thread down with it.
      process.on('unhandledRejection', (reason) => {
        logger.error('unhandled_rejection', {
          error: reason instanceof Error ? reason.message : String(reason),
          ...(reason instanceof Error && reason.stack ? { stack: reason.stack } : {}),
        });
      });
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`AI-Collab failed to start: ${msg}\n`);
      process.exit(1);
    });
}
