import { expect, test, type Page } from '@playwright/test';
import { aiRow, aisSheet, openAi, openAis } from './ais.js';
import { startOwnServer, type OwnServer } from './servers.js';

/** "Your AIs" on two devices of the owner, against a server of its own. */

let server: OwnServer;
test.afterEach(() => server.stop());

const notes = (page: Page) => page.getByRole('dialog', { name: 'About you and your projects' });
const field = (page: Page) => notes(page).getByRole('textbox', { name: 'Notes' });
/** The owner takes this device up again. */
const comeBack = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));

test('what was changed on one device is there on the other one', async ({ page, browser }) => {
  server = await startOwnServer();
  const { id } = (await (await page.request.post(`${server.url}/api/profiles`, {
    data: { name: 'About me', kind: 'user_default', contentMd: 'Teacher in Leeds.' },
  })).json()).profile as { id: string };
  const other = await browser.newContext({ serviceWorkers: 'block' });
  try {
    await page.goto(server.url);
    await openAis(page);
    await expect(aiRow(page, 'About you')).toContainText('Teacher in Leeds.');

    const second = await other.newPage();
    await second.goto(server.url);
    await openAis(second);
    await aiRow(second, 'About you').click();
    // Right there, without looking for it among the notes about projects.
    await expect(field(second)).toHaveValue('Teacher in Leeds.');
    await field(second).fill('Baker in York.');
    await notes(second).getByRole('button', { name: 'Save' }).click();
    await expect(second.locator('.toast-item')).toContainText('Saved');
    await notes(second).getByRole('button', { name: 'Close' }).click();
    await openAi(second, 'Claude');
    await aisSheet(second).getByRole('switch', { name: 'Claude: Web search' }).click();
    await expect(aisSheet(second).getByRole('switch', { name: 'Claude: Web search' })).not.toBeChecked();

    await comeBack(page);
    await expect(aiRow(page, 'About you')).toContainText('Baker in York.');
    await openAi(page, 'Claude');
    await expect(aisSheet(page).getByRole('switch', { name: 'Claude: Web search' })).not.toBeChecked();

    // Also when it was closed meanwhile, so that nobody goes on writing in the words of yesterday.
    await aisSheet(page).getByRole('button', { name: 'Close' }).click();
    await page.request.patch(`${server.url}/api/profiles/${id}`, { data: { contentMd: 'Baker in Hull.' } });
    await openAis(page);
    await aiRow(page, 'About you').click();
    await expect(field(page)).toHaveValue('Baker in Hull.');
  } finally {
    await other.close();
  }
});

test('notes that were changed on both are not written over', async ({ page }) => {
  server = await startOwnServer();
  await page.goto(server.url);
  await openAis(page);
  await aiRow(page, 'About you').click();
  await expect(notes(page).getByText('New notes')).toBeVisible();
  // Written on another device, while the empty form stands open here. A second one beside it would push it out of every question.
  const { id } = (await (await page.request.post(`${server.url}/api/profiles`, {
    data: { name: 'About me', kind: 'user_default', contentMd: 'Teacher in Leeds.' },
  })).json()).profile as { id: string };
  await comeBack(page);
  await expect(field(page)).toHaveValue('Teacher in Leeds.');

  const kept = async () => (await (await page.request.get(`${server.url}/api/profiles`)).json()).profiles as { contentMd: string }[];
  const save = notes(page).getByRole('button', { name: 'Save' });
  await field(page).fill('Teacher in Leeds, two children.');
  await page.request.patch(`${server.url}/api/profiles/${id}`, { data: { contentMd: 'Baker in York.' } });
  await save.click();
  await expect(page.locator('.toast-item')).toContainText('changed on another device');
  await expect(field(page)).toHaveValue('Teacher in Leeds, two children.');
  expect(await kept()).toMatchObject([{ contentMd: 'Baker in York.' }]);
  // The owner has read it, and means it.
  await save.click();
  await expect(page.locator('.toast-item').last()).toContainText('Saved');
  expect(await kept()).toMatchObject([{ contentMd: 'Teacher in Leeds, two children.' }]);
});
