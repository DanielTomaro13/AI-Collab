import path from 'node:path';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { RawTool } from '../../src/server/connections/types.js';
import type { ToolRule } from '../../src/shared/connections.js';
import { DbClient } from '../../src/server/db/client.js';
import { newDeviceCode } from '../../src/server/security/owner-yes.js';
import { connect } from '../connections-harness.js';
import { startStandInService, type StandInService } from '../stand-in-service.js';
import { addVirtualKey, type VirtualKey } from './connection-fakes.js';
import { openList } from './list.js';
import { startSecuredServer, type SecuredServer } from './servers.js';

/** A server that asks devices to sign in, and a notebook that lives on this computer and is connected with it. */
export interface ConnectedServer {
  server: SecuredServer;
  /** The address at which a device can say yes. */
  url: string;
  notebook: StandInService;
  /** A phone that is signed in. */
  pair: (browser: Browser, name?: string) => Promise<Phone>;
  /** Six digits, as the page on the Mac shows them. */
  code: () => string;
  stop: () => Promise<void>;
}

export interface Phone {
  context: BrowserContext;
  page: Page;
  key: VirtualKey;
}

const RULES: Record<string, ToolRule> = { search: 'free', fetch: 'free', create_page: 'ask' };

/** `prepare`: what else was done on the Mac before the first device comes. */
export async function startConnectedServer(
  settings: Record<string, string> = {},
  rules = RULES,
  prepare?: (on: { db: DbClient; tools: RawTool[]; url: string; dir: string }) => void,
): Promise<ConnectedServer> {
  const notebook = await startStandInService();
  const server = await startSecuredServer(settings);
  const dataDir = path.join(server.dir, 'data');
  const db = new DbClient(path.join(dataDir, 'ai-collab.db'));
  const tools = notebook.tools.map(({ answer: _answer, ...tool }) => tool as RawTool);
  connect(db, { tools, url: notebook.url, atHome: true, rules });
  prepare?.({ db, tools, url: notebook.url, dir: server.dir });
  db.close();
  const url = server.url.replace('127.0.0.1', 'localhost');
  return {
    server,
    url,
    notebook,
    code: () => newDeviceCode(dataDir).code,
    pair: async (browser) => {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      const page = await context.newPage();
      const key = await addVirtualKey(page);
      const pin = (await server.auth('pair')).match(/6-Digit PIN : ([\d ]+)/)![1]!.trim();
      await page.goto(url);
      await page.getByLabel('6-digit PIN').fill(pin);
      await page.getByRole('button', { name: 'Connect' }).click();
      await expect(page.locator('.composer-textarea')).toBeVisible();
      return { context, page, key };
    },
    stop: async () => {
      await server.stop();
      await notebook.close();
    },
  };
}

/** The tab "Connections" of the library. */
export async function openConnections(page: Page): Promise<void> {
  const list = await openList(page);
  await list.getByRole('button', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Connections' }).click();
  await expect(page.getByRole('heading', { name: 'Saying yes on this device' })).toBeVisible();
}

/** Enters the number from the Mac and confirms it with the key of the device. */
export async function setUpYes({ page }: Phone, code: string): Promise<void> {
  await page.goto(new URL('/', page.url()).href);
  await openConnections(page);
  await page.locator('.saying-yes input').fill(code);
  await page.getByRole('button', { name: /^Set up/ }).click();
  await expect(page.getByText(/^This device can say yes with/)).toBeVisible();
  await page.keyboard.press('Escape');
  // Closing goes back in the history, which takes a moment. An address that is opened before that would be left again.
  await expect.poll(() => page.evaluate(() => window.history.state as unknown)).toBeNull();
}
