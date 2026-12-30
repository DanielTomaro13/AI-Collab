import path from 'node:path';
import { test as base, type Page } from '@playwright/test';
import { DbClient } from '../../src/server/db/client.js';
import type { LinkedView, ProvidersAnswer } from '../../src/shared/linked.js';
import { CLOUD, GARAGE, STUDY, addLinked, type LinkedInput } from '../linked-harness.js';
import { startOwnServer, type OwnServer } from './servers.js';

/** A model with a long name, which works on the same computer as Study and needs its time. */
export const LONG: LinkedInput = {
  id: 'own:long000001',
  name: 'Qwen3-Coder-Next-80B-FP8',
  byItself: false,
  settings: {
    models: { fast: 'qwen3-coder-next:80b', deep: 'qwen3-coder-next:80b' },
    context: 32_768,
    speed: { reads: 60, writes: 9 },
  },
};

/** Written from right to left, and too small for a team. */
export const LIBRARY: LinkedInput = {
  id: 'own:library001',
  name: 'مكتبة البيت',
  place: 'own-network',
  placeName: 'mini.local',
  address: 'http://mini.local:9000/v1',
  speaks: 'chat',
  settings: { models: { fast: 'local', deep: 'local' }, context: 4_096 },
};

/** Looks like one of the four at a glance. Its first letter is from another alphabet. */
export const LOOKALIKE: LinkedInput = {
  id: 'own:alike00001',
  name: '\u0421laude',
  place: 'company',
  placeName: 'Other Example (api.example.org)',
  address: 'https://api.example.org/v1',
  speaks: 'chat',
  byItself: false,
};

/** An app of its own for these tests, on whose Mac these AIs are linked. Their answers are made up. */
export async function startLinkedMac(ais: readonly LinkedInput[] = [STUDY, GARAGE, CLOUD]): Promise<OwnServer> {
  const mac = await startOwnServer();
  const db = new DbClient(path.join(mac.dir, 'data', 'ai-collab.db'));
  for (const ai of ais) addLinked(db, ai);
  db.close();
  return mac;
}

export const test = base.extend<object, { mac: OwnServer }>({
  mac: [
    async ({}, use) => {
      const mac = await startLinkedMac([STUDY, GARAGE, CLOUD, LONG, LIBRARY, LOOKALIKE]);
      await use(mac);
      await mac.stop();
    },
    { scope: 'worker', timeout: 60_000 },
  ],
  baseURL: async ({ mac }, use) => use(mac.url),
});

/** Changes what the Mac says about the linked AIs, by their short names. The others are not there. Without the four nobody signed in to them. */
export async function linkedAre(page: Page, news: Record<string, Partial<LinkedView>>, theFour = true): Promise<void> {
  await page.route('**/api/providers/health', async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as ProvidersAnswer;
    await route.fulfill({
      response,
      json: {
        ...answer,
        providers: theFour
          ? answer.providers
          : answer.providers.map((one) => ({ ...one, ready: false, installed: false, authStatus: 'missing' })),
        linked: {
          ...answer.linked,
          ais: answer.linked!.ais.filter(({ short }) => short in news).map((ai) => ({ ...ai, ...news[ai.short] })),
        },
      },
    });
  });
}
