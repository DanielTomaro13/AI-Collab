import { expect, test, type Page } from '@playwright/test';
import { expectSavedOnDevice } from './saved.js';
import { startProxy, type Proxy } from './servers.js';

test.use({ serviceWorkers: 'allow' });

let proxy: Proxy;
test.beforeEach(async ({ baseURL }) => {
  proxy = await startProxy(baseURL!);
});
test.afterEach(async () => {
  await proxy.stop();
});

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });

/** Opens the app the way it runs once it is installed: started by its service worker. */
async function openInstalled(page: Page): Promise<void> {
  await page.goto(proxy.url);
  await page.evaluate(async () => {
    const { active } = await navigator.serviceWorker.ready;
    if (active!.state === 'activated') return;
    await new Promise<void>((resolve) =>
      active!.addEventListener('statechange', () => {
        if (active!.state === 'activated') resolve();
      }),
    );
  });
  await page.reload();
  await expect(composer(page)).toBeVisible();
  expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
}

async function ask(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.message-card-footer')).toBeVisible();
  await expectSavedOnDevice(page);
}

test('the app opens with the saved conversation while the Mac sleeps', async ({ page }) => {
  await openInstalled(page);
  await ask(page, 'For the train');
  proxy.instead = () => 'hang';
  await page.reload({ waitUntil: 'commit' });
  await expect(page.locator('.user-bubble')).toContainText('For the train', { timeout: 10_000 });
  await expect(page.locator('.message-card .markdown-body')).toContainText('Claude');
  await expect(page.locator('.status-banner')).toContainText('Your Mac cannot be reached');
  proxy.instead = () => null;
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.status-banner')).toHaveCount(0);
});

test('the list tells which conversations open without the Mac', async ({ page }) => {
  await openInstalled(page);
  const other = `Never opened here ${Date.now()}`;
  const status = await page.evaluate(
    (title) =>
      fetch('/api/threads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      }).then((res) => res.status),
    other,
  );
  expect(status).toBe(201);
  await ask(page, 'For the train');
  await page.goto(proxy.url);
  const row = (title: string) => page.locator('.thread-item').filter({ hasText: title });
  await page.getByRole('button', { name: 'Open conversations' }).click();
  await expect(row(other)).toBeVisible();
  await expect(page.getByText('Only on your Mac')).toHaveCount(0);

  await page.context().setOffline(true);
  await expect(row(other)).toContainText('Only on your Mac');
  const saved = page.locator('.thread-item:not(.only-on-mac)').first();
  await expect(saved).toBeVisible();
  await saved.locator('.thread-item-title-btn').click();
  await expect(page.locator('.user-bubble')).toContainText('For the train');

  await page.context().setOffline(false);
  await expect(page.getByText('Only on your Mac')).toHaveCount(0);
});

test('without a connection and without saved conversations it says so, and goes on by itself', async ({
  page,
}) => {
  await openInstalled(page);
  await page.context().setOffline(true);
  await page.evaluate(() => indexedDB.deleteDatabase('ai-collab-cache'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'No internet connection' })).toBeVisible();
  await expect(page.getByText('No conversations are saved on this device yet.')).toBeVisible();
  await expect(page.getByLabel('6-digit PIN')).toHaveCount(0);
  await page.context().setOffline(false);
  await expect(composer(page)).toBeVisible();
});

test('after signing out without a connection the app still opens, and tells the Mac by itself', async ({
  page,
}) => {
  await openInstalled(page);
  await ask(page, 'For the train');
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Settings' }).click();
  const settings = page.locator('dialog[aria-labelledby="settings-sheet-title"]');
  await settings.getByRole('button', { name: 'Sign out', exact: true }).click();
  await settings.getByRole('button', { name: /^Tap again/ }).click();
  const waits = page.getByText('for your Mac this device is still connected');
  await expect(waits).toBeVisible();
  await page.reload();
  await expect(waits).toBeVisible();
  await expect(page.getByText('For the train')).toHaveCount(0);

  const told = page.waitForResponse('**/api/auth/logout');
  await page.context().setOffline(false);
  expect((await told).status()).toBe(200);
  await expect(waits).toHaveCount(0);
});

test('saved conversations are gone when the Mac was not reached for two weeks', async ({ page }) => {
  await openInstalled(page);
  await ask(page, 'For the train');
  await expect(composer(page)).toBeVisible();
  await proxy.stop();
  const lastSeen = (daysAgo: number) =>
    page.evaluate(
      (cachedAt) =>
        new Promise<void>((resolve) => {
          const open = indexedDB.open('ai-collab-cache');
          open.onsuccess = () => {
            const meta = open.result.transaction('meta', 'readwrite').objectStore('meta');
            const list = meta.get('threadsList');
            list.onsuccess = () => {
              meta.put({ ...list.result, cachedAt }).onsuccess = () => resolve();
            };
          };
        }),
      Date.now() - daysAgo * 24 * 60 * 60 * 1000,
    );
  await lastSeen(13);
  await page.reload();
  await expect(page.locator('.user-bubble')).toContainText('For the train');
  await lastSeen(15);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Your Mac cannot be reached' })).toBeVisible();
  await expect(page.getByText('For the train')).toHaveCount(0);
  const left = await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name));
  expect(left).not.toContain('ai-collab-cache');
});

test('a new version that was only half saved does not replace the one that works', async ({
  page,
}) => {
  await openInstalled(page);
  const html = await (await page.request.get(`${proxy.url}/`)).text();
  const body = html.replace(/\/assets\/index-[\w-]+\.js/, '/assets/index-NotThere.js');
  proxy.instead = (path) => (path === '/' ? { status: 200, type: 'text/html', body } : null);
  expect(await page.evaluate(() => fetch('/').then((r) => r.text()))).toContain('NotThere');
  await page.waitForTimeout(500);
  await proxy.stop();
  await page.goto(proxy.url);
  await expect(page.getByAltText('AI-Collab').first()).toBeVisible();
});
