import { expect, test, type Page } from '@playwright/test';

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

  expect(await remove(page, path)).toBe(200);
  await expect(note(other)).toBeVisible();
  await expect(other.locator('.user-bubble')).toContainText('about rain');
  await expect(box(other)).toHaveValue('And two about snow');

  await other.getByRole('button', { name: 'Send prompt' }).click();
  await expect(other).not.toHaveURL(new RegExp(path));
  await expect(other.locator('.user-bubble')).toHaveText(/And two about snow/);
  await expect(note(other)).toHaveCount(0);
  await expect(box(other)).toHaveValue('');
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
