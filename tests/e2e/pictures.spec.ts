import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { expectSavedOnDevice } from './saved.js';
import { json, startProxy, type Proxy } from './servers.js';

const PNG = fs.readFileSync('tests/e2e/fixtures/tiny.png');
const file = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG });
const isPicture = '**/api/attachments/*';

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const tiles = (page: Page) => page.getByRole('list', { name: 'Your pictures' });
const tile = (page: Page, name: RegExp) => tiles(page).getByRole('button', { name });
/** The width of the picture itself, and 0 while it is not there. */
const loaded = (page: Page, name: RegExp) =>
  tile(page, name).locator('img').evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0));

let proxy: Proxy;
test.beforeEach(async ({ baseURL }) => {
  proxy = await startProxy(baseURL!);
});
test.afterEach(async () => {
  await proxy.stop();
});

async function sendPictures(page: Page, url = '/'): Promise<void> {
  await page.goto(url);
  await page.locator('input.hidden-file-input').setInputFiles([file('menu.png'), file('street.png')]);
  await expect(page.locator('.attachment-chip')).toHaveCount(2);
  await composer(page).fill('Which of these two places is better');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(page.locator('.user-bubble')).toContainText('Which of these two places');
}

test('a question shows the pictures that were sent with it, small and large', async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(isPicture, async (route) => {
    await held;
    await route.continue();
  });
  await sendPictures(page);
  await expect(tiles(page).getByRole('button')).toHaveCount(2);

  // The boxes are there before the pictures, so the text below never moves.
  const before = await page.locator('.user-bubble').boundingBox();
  expect(await loaded(page, /^Picture 1 of 2: menu/)).toBe(0);
  release();
  await expect.poll(() => loaded(page, /^Picture 1 of 2: menu/)).toBeGreaterThan(0);
  await expect.poll(() => loaded(page, /^Picture 2 of 2: street/)).toBeGreaterThan(0);
  expect((await page.locator('.user-bubble').boundingBox())!.height).toBe(before!.height);

  await tile(page, /street/).click();
  const large = page.getByRole('dialog', { name: /street/ });
  const image = large.getByRole('img', { name: /street/ });
  await expect(image).toBeVisible();
  const zoom = large.getByRole('button', { name: 'Zoom in' });
  await zoom.click();
  await expect(zoom).toHaveAttribute('aria-pressed', 'true');
  const viewport = page.viewportSize()!.width;
  expect((await image.boundingBox())!.width).toBeGreaterThan(viewport * 2);
  await large.getByRole('button', { name: 'Close' }).click();
  await expect(large).toBeHidden();
  await expect(tile(page, /street/)).toBeFocused();

  await page.reload();
  await expect.poll(() => loaded(page, /^Picture 2 of 2: street/)).toBeGreaterThan(0);
});

test('a picture that cannot be shown leaves a quiet note', async ({ page }) => {
  await sendPictures(page, proxy.url);
  await expect.poll(() => loaded(page, /menu/)).toBeGreaterThan(0);
  const first = await tile(page, /menu/).locator('img').getAttribute('src');
  // One was deleted, the other one is out of reach.
  proxy.instead = (path) => {
    if (path === first) return json(404, { error: { code: 'NOT_FOUND', message: 'Gone.' } });
    return path.startsWith('/api/attachments/') ? 'drop' : null;
  };
  await page.reload();
  await expect(tiles(page).getByText('No longer there')).toBeVisible();
  await expect(tiles(page)).toContainText('Picture 1 of 2: menu');
  const retry = tile(page, /^Picture 2 of 2: street.* not loaded\. Try again$/);
  await expect(retry).toHaveText('Not loaded. Tap to try again');

  proxy.instead = () => null;
  await retry.click();
  await expect.poll(() => loaded(page, /^Picture 2 of 2: street/)).toBeGreaterThan(0);
});

test('without a connection the note stays until the phone is back online', async ({ page }) => {
  await sendPictures(page, proxy.url);
  await expect.poll(() => loaded(page, /menu/)).toBeGreaterThan(0);
  await expectSavedOnDevice(page);
  proxy.instead = (path) => (path.startsWith('/api/') ? 'drop' : null);
  await page.reload();
  await expect(tile(page, /not loaded/)).toHaveCount(2);
  proxy.instead = () => null;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => loaded(page, /menu/)).toBeGreaterThan(0);
  await expect(tile(page, /not loaded/)).toHaveCount(0);
});
