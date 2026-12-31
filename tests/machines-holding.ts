import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../src/server/clock.js';
import { loadConfig, type AppConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { createLogger } from '../src/server/logger.js';
import type { MachinesDeps } from '../src/server/machines/index.js';
import { pretendPlace } from '../src/server/machines/places/pretend.js';
import type { Place } from '../src/server/machines/places/types.js';
import { readSetup, writeSetup } from '../src/server/machines/setup.js';
import { MachineStore } from '../src/server/machines/store.js';
import type { MachinePlace } from '../src/shared/machines.js';
import type { ProviderId } from '../src/shared/types.js';
import { later, tempDir, until } from './machines-harness.js';
import { SIZE } from './machines-made-up.js';

export const GB = 1024 ** 3;

/** The time stands still until a test moves it. */
export class HandClock implements Clock {
  private readonly timers = new Set<{ ms: number; next: number; fn: () => void }>();
  constructor(public at = Date.parse('2027-03-01T10:00:00Z')) {}
  now = (): number => this.at;
  every(ms: number, fn: () => void): () => void {
    const timer = { ms, next: this.at + ms, fn };
    this.timers.add(timer);
    return () => void this.timers.delete(timer);
  }
  /** As a Mac that wakes up does it: what is due comes once. */
  pass(ms: number): void {
    this.at += ms;
    for (const timer of [...this.timers]) {
      if (timer.next > this.at) continue;
      timer.next = this.at + timer.ms;
      timer.fn();
    }
  }
  get looksAgain(): boolean {
    return this.timers.size > 0;
  }
}

/** The pretend place, with a record of what was asked of it, and with everything that a real one could do wrong. */
export interface SeenPlace extends Place {
  readonly asked: string[];
  kind: MachinePlace;
  /** By reference: `off` does nothing, as if the program did not answer. */
  readonly stuck: Set<string>;
  /** What it takes on the Mac, instead of what the folder takes. */
  readonly sizes: Map<string, number>;
  sentNow: number | null;
  /** Awaited before one is switched on. */
  beforeWake: (() => Promise<void>) | null;
}

export function seenPlace(place: Place): SeenPlace {
  const seen: SeenPlace = {
    ...place,
    asked: [], stuck: new Set(), sizes: new Map(), sentNow: 0, beforeWake: null,
    make: async (spec) => (seen.asked.push('make'), place.make(spec)),
    wake: async (ref) => {
      seen.asked.push('wake');
      await seen.beforeWake?.();
      await place.wake(ref);
    },
    off: async (ref) => {
      seen.asked.push('off');
      if (!seen.stuck.has(ref)) await place.off(ref);
    },
    remove: async (ref) => (seen.asked.push('remove'), place.remove(ref)),
    line: (ref) => (seen.asked.push('line'), place.line(ref)),
    bytes: async (ref) => seen.sizes.get(ref) ?? place.bytes(ref),
    sent: async () => seen.sentNow,
  };
  return seen;
}

export interface Ground {
  root: string;
  config: AppConfig;
  db: DbClient;
  repo: Repository;
  store: MachineStore;
  clock: HandClock;
  place: SeenPlace;
  logger: MachinesDeps['logger'];
  /** A conversation with its workspace switched on. */
  thread(title: string): string;
  /** So much is free on the Mac. */
  free: number;
  freeBytes(): Promise<number>;
  /** What is on, by the word of the place. */
  areOn(): Promise<string[]>;
}

export function configOf(root: string): AppConfig {
  const env = {
    AI_COLLAB_DATA_DIR: path.join(root, 'data'), AI_COLLAB_SANDBOX_DIR: path.join(root, 'sandbox'),
    AI_COLLAB_DEFAULT_TRANSPORT: 'mock', AI_COLLAB_PRETEND_WORKSPACES: 'true', LOG_LEVEL: 'error',
  };
  return loadConfig(env, { envFilePath: null, baseEnv: {} });
}

/** A set-up in a folder of its own. Nothing of it is left after the test. */
export function ground(o: { agents?: ProviderId[]; root?: string; isSetUp?: boolean } = {}): Ground {
  const root = o.root ?? tempDir();
  const config = configOf(root);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const db = new DbClient(config.paths.dbPath);
  later(() => db.close());
  const repo = new Repository(db, config.paths.attachmentsDir);
  const store = new MachineStore(db);
  const clock = new HandClock();
  if (o.isSetUp !== false) {
    writeSetup(db, config, { place: 'pretend', agents: o.agents ?? ['claude', 'antigravity', 'grok'], size: SIZE, wall: null }, clock.now());
  }
  const real = pretendPlace({ dir: config.paths.machinesDir, config });
  // Also when a test fails nothing goes on after it.
  later(async () => {
    for (const { ref, isOn } of await real.list()) if (isOn) await real.off(ref);
  });
  const place = seenPlace(real);
  const known: Ground = {
    root, config, db, repo, store, clock, place, free: 100 * GB,
    logger: createLogger('error', undefined, { stdoutWriter: () => {} }),
    thread(title) {
      const { id } = repo.createThread({ title });
      store.switchThread(id, { isOn: true, knowsYou: false });
      return id;
    },
    freeBytes: async () => known.free,
    areOn: async () => (await place.list()).filter(({ isOn }) => isOn).map(({ ref }) => ref),
  };
  return known;
}

export const setupOf = ({ db, config }: Ground) => readSetup(db, config);
export { later, tempDir, until };
