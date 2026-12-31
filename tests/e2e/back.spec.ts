import { expect, test, type Page } from '@playwright/test';
import { onlyHere, openList, titleIn } from './list.js';

/** Going back closes the panel on top and nothing else. */

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message prompt' });
const panel = (page: Page) => page.locator('dialog[open]');
const list = (page: Page) => page.locator('.thread-drawer.open');
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });

async function ask(page: Page, text: string): Promise<string> {
  const before = page.url();
  await composer(page).fill(text);
  await button(page, 'Send prompt').click();
  await expect(page).not.toHaveURL(before);
  await expect(page.locator('.user-bubble', { hasText: text })).toBeVisible();
  return page.url();
}

/** Two conversations with the start page before them. The second one is open. */
async function openTwo(page: Page): Promise<{ first: string; second: string }> {
  await page.goto('/');
  const start = page.url();
  const first = await ask(page, 'Where do pears grow');
  await button(page, 'Open conversations').click();
  await button(page, 'New conversation').click();
  await expect(page).not.toHaveURL(first);
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
  const second = page.url();
  expect(second).not.toBe(start);
  return { first, second };
}

async function openAis(page: Page): Promise<void> {
  await openList(page);
  await list(page).getByRole('button', { name: 'Your AIs' }).click();
}

const panels: Array<[string, (page: Page) => Promise<void>]> = [
  ['Settings', (page) => button(page, 'Open Settings').click()],
  ['the Room Brief', (page) => button(page, 'Open Room Brief').click()],
  ['Who does what', (page) => page.getByRole('button', { name: /^Who does what/ }).click()],
  ['who answers', (page) => page.locator('button.mode-pill-btn').click()],
  ['what the agents may use', (page) => page.locator('button.access-chip').click()],
  ['Your AIs', openAis],
];

for (const [name, open] of panels) {
  test(`back closes ${name} and stays in the conversation`, async ({ page }) => {
    const { first, second } = await openTwo(page);
    await open(page);
    await expect(panel(page)).toHaveCount(1);
    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    expect(page.url()).toBe(second);

    // Closed by hand, a panel leaves nothing behind that back would have to get through.
    await open(page);
    await expect(panel(page)).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await page.waitForTimeout(200);
    await page.goBack();
    await expect(page).toHaveURL(first);
    await expect(page.locator('.user-bubble', { hasText: 'Where do pears grow' })).toBeVisible();
  });
}

test('the list closes on its own, and choosing from it is one step', async ({ page }) => {
  const { first, second } = await openTwo(page);
  const title = onlyHere('Where do pears grow');
  await page.request.patch(new URL(first).pathname.replace('/t/', '/api/threads/'), { data: { title } });
  await openList(page);
  await page.goBack();
  await expect(list(page)).toHaveCount(0);
  expect(page.url()).toBe(second);

  await titleIn(await openList(page), title).click();
  await expect(page).toHaveURL(first);
  await expect(list(page)).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(second);
  await expect(list(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Just ask' })).toBeVisible();
});

test('a panel that opens another one is one step, and forward does not get stuck', async ({ page }) => {
  const { second } = await openTwo(page);
  await page.locator('button.access-chip').click();
  await button(page, 'Change this under Your AIs').click();
  await expect(panel(page)).toHaveCount(1);
  await expect(panel(page).getByRole('heading', { name: 'Your AIs', level: 2 })).toBeVisible();
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(second);

  await page.goForward();
  await page.waitForTimeout(300);
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(second);
  await button(page, 'Open Settings').click();
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(second);
});

test('each page of "Your AIs" is one step, and what opens on top of it is another', async ({ page }) => {
  const { second } = await openTwo(page);
  const title = panel(page).getByRole('heading', { level: 2 });
  await openAis(page);
  await panel(page).getByRole('button', { name: /^Claude/ }).click();
  await expect(title).toHaveText('Claude');
  await page.goBack();
  await expect(title).toHaveText('Your AIs');
  await panel(page).getByRole('button', { name: /^Remembered/ }).click();
  await expect(title).toHaveText('Remembered');
  await panel(page).getByRole('button', { name: 'Back' }).click();
  await expect(title).toHaveText('Your AIs');
  await panel(page).getByRole('button', { name: /^About you/ }).click();
  await expect(panel(page)).toHaveCount(2);
  await page.goBack();
  await expect(panel(page)).toHaveCount(1);
  await expect(title).toHaveText('Your AIs');
  await page.goBack();
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(second);
});

test('after a reload with a panel open, back still goes to the conversation before', async ({ page }) => {
  const { first, second } = await openTwo(page);
  await button(page, 'Open Settings').click();
  await expect(panel(page)).toHaveCount(1);
  await page.reload();
  await expect(composer(page)).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  expect(page.url()).toBe(second);
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(first);
});
