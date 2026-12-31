import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startOwnServer, type OwnServer } from './servers.js';

/**
 * From a file of the owner to a finished one, with the real server, a folder in place of a workspace, and the agent that
 * stands in for the real ones. What arrives is compared byte by byte, which no made-up answer can show.
 */

/** Every byte there is, and in no order that a text could have. */
const PRICES = Buffer.from(Array.from({ length: 84_000 }, (_, i) => (i * 7 + (i >> 8)) % 256));
const GIVEN = 'prices, new ü.xlsx';

let server: OwnServer;
test.beforeEach(async () => {
  server = await startOwnServer({ AI_COLLAB_PRETEND_WORKSPACES: 'true' });
});
test.afterEach(() => server.stop());

const filesNamed = (name: string): string[] =>
  fs.readdirSync(server.dir, { recursive: true, encoding: 'utf8' }).filter((file) => path.basename(file) === name).map((file) => path.join(server.dir, file));

/** Asks, and comes back when the answer is finished. */
async function ask(page: Page, text: string): Promise<void> {
  const footers = page.locator('main .message-card-footer');
  const before = await footers.count();
  await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
  await page.getByRole('button', { name: 'Send prompt' }).click();
  await expect(footers).toHaveCount(before + 1, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: 'Stop the answer' })).toBeHidden({ timeout: 60_000 });
}

/** A conversation that has begun, and its workspace is switched on. */
async function open(page: Page): Promise<void> {
  // Without a sheet for sharing, which would cover the page, a file goes to the downloads.
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: undefined }));
  await page.goto(server.url);
  await ask(page, '@claude Hello');
  await page.locator('.access-chip').click();
  const access = page.getByRole('dialog', { name: 'What agents can use here' });
  await access.getByRole('switch', { name: 'Workspace' }).click();
  await expect(access.getByRole('switch', { name: 'Workspace' })).toHaveAttribute('aria-checked', 'true');
  await access.getByRole('button', { name: 'Done' }).click();
}

const made = (page: Page) => page.locator('.message-card').last().getByRole('region', { name: 'Made for you' });

/** What the browser has saved, and under which name. */
async function save(page: Page, name: string): Promise<{ as: string; bytes: Buffer }> {
  const [file] = await Promise.all([page.waitForEvent('download'), made(page).getByRole('button', { name: `Save ${name}` }).click()]);
  return { as: file.suggestedFilename(), bytes: fs.readFileSync(await file.path()) };
}

test('a file goes in as it is, the AI works there, and what it made can be saved', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page);
  await page.locator('input.hidden-file-input').setInputFiles([{ name: GIVEN, mimeType: '', buffer: PRICES }]);
  await expect(page.locator('.attachment-chip')).toHaveText([`${GIVEN}82 KB`]);
  await ask(page, '@claude Make a price list out of this');
  await expect(page.locator('.user-bubble').last().getByRole('list', { name: 'Your files for the workspace' })).toContainText(`${GIVEN}82 KB`);

  const arrived = filesNamed(GIVEN);
  expect(arrived.map((file) => path.basename(path.dirname(file)))).toEqual(['from-you']);
  expect(fs.readFileSync(arrived[0]!).equals(PRICES)).toBe(true);

  await expect(made(page).getByRole('listitem')).toHaveCount(2);
  const { as, bytes } = await save(page, 'price-list.csv');
  expect([as, bytes.toString()]).toEqual(['price-list.csv', 'Bread;3.2\nRolls;0.8\nCake;2.4\n']);
});

test('one that is too large for a copy on the Mac comes straight out of the workspace', async ({ page }) => {
  test.setTimeout(120_000);
  await open(page);
  await ask(page, '@claude Give me a large file');
  const { as, bytes } = await save(page, 'film.mov');
  expect([as, bytes.length]).toEqual(['film.mov', 27_000_000]);
});
