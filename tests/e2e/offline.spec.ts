import { expect, test, type Page } from '@playwright/test';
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
}

test('the app opens with the saved conversation while the Mac sleeps', async ({ page }) => {
  await openInstalled(page);
  await ask(page, 'For the train');
  proxy.hang = true;
  await page.reload({ waitUntil: 'commit' });
  await expect(page.locator('.user-bubble')).toContainText('For the train', { timeout: 10_000 });
  await expect(page.locator('.message-card .markdown-body')).toContainText('Claude');
  await expect(page.locator('.status-banner')).toContainText('Your Mac cannot be reached');
  proxy.hang = false;
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.status-banner')).toHaveCount(0);
});

test('a new version that was only half saved does not replace the one that works', async ({
  page,
}) => {
  await openInstalled(page);
  const html = await (await page.request.get(`${proxy.url}/`)).text();
  proxy.replace['/'] = {
    status: 200,
    type: 'text/html',
    body: html.replace(/\/assets\/index-[\w-]+\.js/, '/assets/index-NotThere.js'),
  };
  expect(await page.evaluate(() => fetch('/').then((r) => r.text()))).toContain('NotThere');
  await page.waitForTimeout(500);
  await proxy.stop();
  await page.goto(proxy.url);
  await expect(page.getByAltText('AI-Collab').first()).toBeVisible();
});
