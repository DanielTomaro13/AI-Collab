import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { Repository } from '../../src/server/db/repo.js';
import { setUpYes, startConnectedServer, type ConnectedServer, type Phone } from './connected.js';

/*
 * A folder of the owner goes into a workspace, an AI changes it there, and what the owner takes is on the Mac: with the real
 * server, a phone that is signed in, a real folder, a folder in place of the workspace, and the agent that stands in for the real ones.
 */

const FILES: Record<string, string> = {
  'README.md': '# Shop\n\nSells bread.\n',
  'package.json': '{ "name": "shop", "scripts": { "test": "node test.js" } }\n',
  'src/price.js': 'export const price = 1;\n',
  'test.js': "console.log('1 passed');\n",
  '.env': 'NAME=shop\n',
};
const EUROS = '# Shop\n\nThe prices are in euros.\n\nSells bread.\n';

let mac: ConnectedServer;
let phone: Phone;
let folder: string;

test.beforeEach(async ({ browser }) => {
  test.setTimeout(180_000);
  mac = await startConnectedServer({ AI_COLLAB_PRETEND_WORKSPACES: 'true' }, undefined, ({ db }) => {
    new Repository(db).setAccessLimit('claude', { web: true, files: true, changes: true });
  });
  folder = path.join(mac.server.dir, 'shop');
  for (const [name, text] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
  await mac.server.run('projects.ts', 'add', folder, '--name', 'shop');
  await mac.server.run('projects.ts', 'changes', 'shop', 'on');
  phone = await mac.pair(browser);
  await setUpYes(phone, mac.code());
});
test.afterEach(async () => {
  await phone?.context.close();
  await mac?.stop();
});

const button = (at: Page | Locator, name: string | RegExp) => at.getByRole('button', { name });
const access = (page: Page) => page.getByRole('dialog', { name: 'What agents can use here' });
const choice = (page: Page) => access(page).getByRole('region', { name: 'Project in the workspace' });
const card = (page: Page, hasText: string | RegExp) => page.locator('.changes-card').filter({ hasText });
const changes = (page: Page) => page.locator('dialog.changes-dialog');
const onMac = (name: string) => fs.readFileSync(path.join(folder, name), 'utf8');

/** The copies of a file of the project that are in a workspace. Those in the moments to go back to are none of them. */
const inside = (name: string): string[] => {
  const places = path.join(mac.server.dir, 'data', 'pretend-workspaces');
  if (!fs.existsSync(places)) return [];
  return fs.readdirSync(places, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(path.join('shop', name)) && !file.startsWith(`states${path.sep}`)).map((file) => path.join(places, file));
};

/** Asks, and comes back when the answer is finished. */
async function ask(page: Page, text: string): Promise<void> {
  const footers = page.locator('main .message-card-footer');
  const before = await footers.count();
  await page.getByRole('textbox', { name: 'Message prompt' }).fill(text);
  await button(page, 'Send prompt').click();
  await expect(footers).toHaveCount(before + 1, { timeout: 60_000 });
  await expect(button(page, 'Stop the answer')).toBeHidden({ timeout: 60_000 });
}

test('it goes in with a yes, comes back onto the card, and out again', async () => {
  const { page, key } = phone;
  await page.goto(mac.url);
  await ask(page, '@claude Hello');
  await page.locator('.access-chip').click();
  await access(page).getByRole('switch', { name: 'Workspace' }).click();
  const at = choice(page);
  await at.getByRole('radio', { name: 'shop' }).check();
  const asked = at.getByRole('group', { name: 'Put a copy of “shop” in?' });
  await expect(asked).toContainText('4 files');
  await expect(asked).toContainText('Stays out: 1 file that may hold a password or key.');
  // Whoever holds the phone and is not the owner puts nothing in.
  await key.confirm(false);
  await button(asked, /^Yes, with /).click();
  await expect(at.getByRole('alert')).toContainText('“shop” stays out');
  await key.confirm(true);
  await button(asked, /^Yes, with /).click();
  await expect(at).toContainText('Goes in with your next question.');
  await at.getByRole('switch', { name: 'Suggest file changes' }).click();
  await expect(at.getByRole('switch', { name: 'Suggest file changes' })).toHaveAttribute('aria-checked', 'true');
  await button(access(page), 'Done').click();
  expect(inside('README.md')).toEqual([]);

  await ask(page, '@claude Write the currency in the project');
  const waiting = card(page, '1 file changed in a copy of “shop”');
  await expect(waiting).toContainText('Nothing in your folder has changed yet.');
  expect(inside('README.md').map((file) => fs.readFileSync(file, 'utf8'))).toEqual([EUROS]);
  expect(inside('.env')).toEqual([]);
  expect(onMac('README.md')).toBe(FILES['README.md']);

  await button(waiting, 'Look at the changes').click();
  await expect(changes(page)).toContainText('The prices are in euros.');
  await button(changes(page), 'Good').click();
  await expect(changes(page).locator('.changes-untested')).toContainText('The workspace reports: cd shop && npm test ended well at ');
  await button(changes(page), 'Apply 1 file to “shop”').click();
  await button(changes(page), 'Yes, apply 1 file').click();
  await expect(card(page, 'Applied to “shop” at')).toBeVisible();
  expect(onMac('README.md')).toBe(EUROS);

  // The owner goes on with it on the Mac, and that goes in with a tap and the next question.
  fs.writeFileSync(path.join(folder, 'src', 'price.js'), 'export const price = 2;\n');
  await ask(page, '@claude Hello again');
  const news = page.getByRole('region', { name: '“shop” on your Mac' });
  await expect(news).toContainText('1 file changed on your Mac since the copy went in.');
  await button(news, 'Bring them in').click();
  await expect(news).toContainText('What has changed until then goes in with your next question.');
  expect(inside(path.join('src', 'price.js')).map((file) => fs.readFileSync(file, 'utf8'))).toEqual([FILES['src/price.js']]);
  await ask(page, '@claude Hello once more');
  expect(inside(path.join('src', 'price.js')).map((file) => fs.readFileSync(file, 'utf8'))).toEqual(['export const price = 2;\n']);
  await expect(news).toHaveCount(0);

  // An undo is for the Mac alone. The workspace keeps it, and says so.
  const applied = card(page, 'Applied to “shop” at');
  await button(applied, 'Undo').click();
  await button(applied, 'Yes, undo').click();
  await expect(card(page, 'Undone at')).toContainText('This file in “shop” is as it was before.');
  expect(onMac('README.md')).toBe(FILES['README.md']);
  await expect(page.getByRole('region', { name: '“shop” in the workspace' })).toContainText('1 change that you did not take is still in the workspace.');

  await page.reload();
  await page.locator('.access-chip').click();
  await expect(at).toContainText('· 4 files.');
  await button(at, 'Take it out').click();
  const takesOut = at.getByRole('group', { name: 'Take “shop” out?' });
  await expect(takesOut).toContainText('The moments you can go back to still hold the copy. Start fresh deletes them too.');
  await button(takesOut, 'Yes, take it out').click();
  await expect(at.getByText('“shop” is out. What was said here stays.')).toBeVisible();
  // Its copy goes before anybody works there again.
  await button(access(page), 'Done').click();
  await ask(page, '@claude Write the currency in the project');
  await expect(page.locator('.message-card').last()).toContainText('There is no project in the workspace.');
  expect(inside('README.md')).toEqual([]);
  expect(Object.keys(FILES).map(onMac)).toEqual(Object.keys(FILES).map((name) => (name === 'src/price.js' ? 'export const price = 2;\n' : FILES[name])));
});
