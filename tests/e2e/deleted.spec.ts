import { expect, test, type Page } from '@playwright/test';
import { copiesOnDevice, expectSavedOnDevice } from './saved.js';

const box = (page: Page) => page.locator('.composer-textarea');
const note = (page: Page) => page.getByText(/^This conversation was deleted on another device/);

/** Asks something in a new conversation of the real app. Resolves to its address. */
async function ask(page: Page, question: string): Promise<string> {
  await page.goto('/');
  await box(page).fill(question);
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await page.waitForURL(/\/t\//);
  await expect(page.locator('.user-bubble')).toContainText(question);
  await expect(page.getByRole('button', { name: /^Stop/ })).toHaveCount(0, { timeout: 20_000 });
  return new URL(page.url()).pathname;
}

const remove = (page: Page, path: string) =>
  page.evaluate((id) => fetch(`/api/threads/${id}`, { method: 'DELETE' }).then((r) => r.status), path.slice(3));

test('says that the open conversation was deleted elsewhere, and sends what was typed in a new one', async ({
  page,
  context,
}) => {
  const path = await ask(page, 'Two sentences about rain');
  const other = await context.newPage();
  await other.goto(path);
  await expect(other.locator('.user-bubble')).toContainText('about rain');
  await box(other).fill('And two about snow');
  await expectSavedOnDevice(other);

  expect(await remove(page, path)).toBe(200);
  await expect(note(other)).toBeVisible();
  await expect.poll(() => copiesOnDevice(other)).not.toContain(path.slice(3));
  await expect(other.locator('.user-bubble')).toContainText('about rain');
  await expect(box(other)).toHaveValue('And two about snow');

  await other.getByRole('button', { name: 'Send prompt' }).click();
  await expect(other).not.toHaveURL(new RegExp(path));
  await expect(other.locator('.user-bubble')).toHaveText(/And two about snow/);
  await expect(note(other)).toHaveCount(0);
  await expect(box(other)).toHaveValue('');
});

test('keeps what was typed once when another window of the device has moved it already', async ({ page }) => {
  const path = await ask(page, 'Two sentences about fog');
  await box(page).fill('And two about frost');
  await expectSavedOnDevice(page);
  await page.evaluate(() => localStorage.setItem('ai_collab_draft_new', 'And two about frost'));
  expect(await remove(page, path)).toBe(200);
  await expect(note(page)).toBeVisible();
  await expect(box(page)).toHaveValue('And two about frost');
});

test('finds out about it as soon as the device is connected again', async ({ page, browser, baseURL }) => {
  const path = await ask(page, 'Two sentences about hail');
  const phone = await browser.newContext({ baseURL });
  const other = await phone.newPage();
  await other.goto(path);
  await expect(other.locator('.user-bubble')).toContainText('about hail');
  await phone.setOffline(true);
  await expect(other.getByText('No internet connection.')).toBeVisible();
  expect(await remove(page, path)).toBe(200);
  await phone.setOffline(false);
  await expect(note(other)).toBeVisible({ timeout: 20_000 });
  await phone.close();
});

test('says so when a link leads to a deleted conversation, and keeps what was typed in it', async ({
  page,
}) => {
  const path = await ask(page, 'Two sentences about fog');
  await box(page).fill('And two about dew');
  await page.goto('/');
  expect(await remove(page, path)).toBe(200);
  await page.goto(path);
  await expect(
    page.getByText('This conversation was deleted. What you typed there waits in a new one.'),
  ).toBeVisible();
  await expect(box(page)).toHaveValue('And two about dew');
  await expect(page).toHaveURL(/\/$/);
});

test('says it in plain words when the page only learns it from sending', async ({ page }) => {
  const path = await ask(page, 'Two sentences about ice');
  await page.route(`**/api/threads/${path.slice(3)}/runs`, (route) =>
    route.fulfill({
      status: 404,
      json: { error: { code: 'NOT_FOUND', message: `Thread "${path.slice(3)}" not found.` } },
    }),
  );
  await box(page).fill('One more');
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(note(page)).toBeVisible();
  await expect(box(page)).toHaveValue('One more');
  await expect(page.locator('body')).not.toContainText(path.slice(3));
});

test('takes the text along when the deleted conversation is left', async ({ page, context }) => {
  const path = await ask(page, 'Two sentences about wind');
  const other = await context.newPage();
  await other.goto(path);
  await expect(other.locator('.user-bubble')).toContainText('about wind');
  expect(await remove(page, path)).toBe(200);
  await expect(note(other)).toBeVisible();
  await box(other).fill('And two about storms');

  await other.goto('/');
  await expect(box(other)).toHaveValue('And two about storms');
});

test('leaves no copy on a device that was not looking when it was deleted', async ({ page }) => {
  const archived = (await ask(page, 'Two sentences about snails')).slice(3);
  await expectSavedOnDevice(page);
  const deleted = (await ask(page, 'Two sentences about slugs')).slice(3);
  await expectSavedOnDevice(page);
  await page.goto('about:blank');
  await page.request.patch(`/api/threads/${archived}`, { data: { archived: true } });
  await page.request.delete(`/api/threads/${deleted}`);

  await page.goto('/');
  await expect.poll(() => copiesOnDevice(page)).not.toContain(deleted);
  // The list leaves this one out as well, but it is still there and opens without the Mac.
  await page.route('**/api/**', (route) => route.abort());
  await page.goto(`/t/${archived}`);
  await expect(page.locator('.user-bubble')).toContainText('about snails');
});

test('leaves no copy when the app is closed while there is still time for Undo', async ({ page }) => {
  const id = (await ask(page, 'Two sentences about newts')).slice(3);
  // A name of its own, because the app may still find a better one than the question.
  expect((await page.request.patch(`/api/threads/${id}`, { data: { title: 'All about newts' } })).status()).toBe(200);
  await expectSavedOnDevice(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open conversations' }).click();
  const row = page.locator('.thread-item', { hasText: 'about newts' }).first();
  await row.getByRole('button', { name: 'Delete conversation' }).click();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
  expect(await copiesOnDevice(page)).toContain(id);

  // The Mac does not answer before the page is gone.
  await page.route(`**/api/threads/${id}`, () => {});
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => copiesOnDevice(page)).not.toContain(id);
});
