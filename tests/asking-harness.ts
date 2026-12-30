import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdapterRegistry } from '../src/server/adapters/registry.js';
import type { StreamWithControlOptions } from '../src/server/adapters/types.js';
import { loadConfig } from '../src/server/config.js';
import { DbClient } from '../src/server/db/client.js';
import { Repository } from '../src/server/db/repo.js';
import { LinkedAdapter } from '../src/server/linked/adapter.js';
import type { LinkedLimits } from '../src/server/linked/asking.js';
import { permitsOf } from '../src/server/linked/permit.js';
import { readAddress } from '../src/server/linked/place.js';
import type { LinkedAi, Permit } from '../src/server/linked/types.js';
import type { Logger } from '../src/server/logger.js';
import { goneHealth } from '../src/shared/linked.js';
import type { AdapterEvent, AdapterTurnRequest } from '../src/shared/types.js';
import { CLOUD, GARAGE, STUDY, addLinked, type LinkedInput } from './linked-harness.js';

/** Short enough for a test, long enough for a slow computer. */
export const QUICK: LinkedLimits = {
  loadMs: 3_000,
  firstWordMs: 3_000,
  answerMs: 6_000,
  lookMs: 2_000,
  behindEndMs: 100,
  pausesMs: [20, 40],
  longestPauseMs: 1_500,
  tickMs: 20,
  sleptMs: 10_000,
};

export interface Told {
  events: AdapterEvent[];
  text: string;
  thinking: string;
  stages: string[];
  /** In dollars, of the last event that says it. */
  costUsd: number | undefined;
  done?: Extract<AdapterEvent, { type: 'done' }>;
  error?: Extract<AdapterEvent, { type: 'error' }>;
}

export async function listenTo(stream: AsyncIterable<AdapterEvent>, on?: (event: AdapterEvent) => void): Promise<Told> {
  const events: AdapterEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    on?.(event);
  }
  const all = <T extends AdapterEvent['type']>(type: T) => events.filter((one): one is Extract<AdapterEvent, { type: T }> => one.type === type);
  const costs = [...all('usage'), ...all('done')].map(({ usage }) => usage?.costUsd).filter((cost) => cost !== undefined);
  return {
    events,
    text: all('text_delta').map(({ text }) => text).join(''),
    thinking: all('thinking_delta').map(({ text }) => text).join(''),
    stages: all('stage').map(({ stage }) => stage),
    costUsd: costs.at(-1),
    ...(all('done')[0] ? { done: all('done')[0] } : {}),
    ...(all('error')[0] ? { error: all('error')[0] } : {}),
  };
}

export interface Desk {
  db: DbClient;
  dir: string;
  permits: ReturnType<typeof permitsOf>;
  /** Links it as the page on the Mac does: a row and a file. */
  link(input: LinkedInput, address: string, key?: string): { ai: LinkedAi; permit: Permit };
  adapterOf(ai: LinkedAi, o?: { limits?: Partial<LinkedLimits>; onSeen?: (isThere: boolean) => void }): LinkedAdapter;
  close(): void;
}

export function openDesk(): Desk {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asking-'));
  const db = new DbClient(path.join(dir, 'test.db'));
  const permits = permitsOf(dir);
  return {
    db,
    dir,
    permits,
    link(input, typed, key) {
      const read = readAddress(typed);
      const place = input.place === 'company' ? 'company' : read.place;
      const ai = addLinked(db, { ...input, place, address: read.address });
      const permit = { address: read.address, place, ...(key ? { key } : {}) };
      permits.write(ai.id, permit);
      return { ai, permit };
    },
    adapterOf: (ai, { limits, onSeen } = {}) =>
      new LinkedAdapter(ai.id, {
        db,
        dataDir: dir,
        contextBudgetTokens: 24_000,
        health: goneHealth,
        limits: { ...QUICK, ...limits },
        ...(onSeen ? { onSeen: (_id, isThere) => onSeen(isThere) } : {}),
      }),
    close() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The registry of the app with linked AIs that are asked for real, and with what it writes into its log. */
export function registryOf(desk: Desk, env: Record<string, string> = {}) {
  const logs: string[] = [];
  const write = (event: string, fields: unknown) => void logs.push(JSON.stringify([event, fields]));
  const logger = { debug: write, info: write, warn: write, error: write } as unknown as Logger;
  const usual = { AI_COLLAB_DATA_DIR: desk.dir, AI_COLLAB_SANDBOX_DIR: path.join(desk.dir, 'sandbox'), AI_COLLAB_DEFAULT_TRANSPORT: 'cli', SANDBOX_MODE: 'off' };
  const registry = new AdapterRegistry({
    config: loadConfig({ ...usual, ...env }, { envFilePath: null, baseEnv: {} }),
    circuitStore: new Repository(desk.db),
    logger,
    linked: { db: desk.db, dataDir: desk.dir },
    linkedLimits: QUICK,
  });
  const ask = (ai: LinkedAi, { request, ...more }: Omit<Partial<StreamWithControlOptions>, 'request'> & { request?: Partial<AdapterTurnRequest> } = {}) =>
    listenTo(registry.streamTurn({ request: requestTo(ai, request), userInitiated: true, ...more }));
  return { registry, logs, ask };
}

export const requestTo = (ai: Pick<LinkedAi, 'id'>, more: Partial<AdapterTurnRequest> = {}): AdapterTurnRequest => ({
  runId: 'run-1',
  threadId: 'thread-1',
  provider: ai.id,
  systemPrompt: 'Be brief.',
  prompt: 'How is the sea?',
  quality: 'fast',
  signal: new AbortController().signal,
  ...more,
});

/** One of each kind, whose answers come from the stand-in. */
export const KINDS = {
  ollama: STUDY,
  /** Another program at home. */
  program: { ...GARAGE, placeName: 'llama.cpp', settings: { ...GARAGE.settings, models: { fast: 'small:8b', deep: 'tiny:1b' } } },
  company: { ...CLOUD, settings: { ...CLOUD.settings, models: { fast: 'small:8b', deep: 'tiny:1b' } } },
} satisfies Record<string, LinkedInput>;
